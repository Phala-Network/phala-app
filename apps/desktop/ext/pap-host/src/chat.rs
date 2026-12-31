//! What the chat needs of the desktop: where its secrets are kept, and its
//! sign-in, with keys of its own apart from the profiles.

use std::sync::{Arc, Mutex, PoisonError};

use chat_host::{Credential, GivenUp, SealedValues};
use desktop_core::{
    client::CallError,
    contracts::{AccountBalance, ServiceProvider},
    protocol::rpc,
    text::{Message, Text},
    ui_api::{self, blocking, Backend},
};
use keyring_core::CredentialStore;
use serde::Serialize;
use serde_json::Value;
use tokio::sync::RwLock;

use crate::field;

/// Where the chat keeps what only this device has.
pub(crate) fn values() -> Result<SealedValues, String> {
    let dir = desktop_core::paths::app_data_dir()?.join("chats");
    Ok(SealedValues::new(dir, credential_store))
}

/// The store that keeps the keys. The App Store build has the entitlements of
/// a provisioning profile, which the data protection keychain needs; Apple
/// recommends it over the login keychain where it can be used.
fn credential_store() -> Option<Arc<CredentialStore>> {
    #[cfg(all(target_os = "macos", feature = "mac-app-store"))]
    let store = apple_native_keyring_store::protected::Store::new();
    #[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
    let store = apple_native_keyring_store::keychain::Store::new();
    #[cfg(windows)]
    let store = windows_native_keyring_store::Store::new();
    #[cfg(target_os = "linux")]
    let store = zbus_secret_service_keyring_store::Store::new();
    match store {
        Ok(store) => Some(store),
        Err(error) => {
            tracing::warn!("Cannot open the system's credential store: {error}");
            None
        }
    }
}

/// Where a key may still work.
#[derive(Clone, PartialEq, Serialize)]
#[cfg_attr(test, derive(Debug))]
pub(crate) struct KeyLeft {
    provider: ServiceProvider,
    /// The account's name, where it is known. Only for the page, never for a log.
    #[serde(skip_serializing_if = "Option::is_none")]
    account: Option<String>,
}

impl KeyLeft {
    fn of(key: &GivenUp) -> Self {
        Self {
            provider: provider(&key.credential.issuer),
            account: key.name.clone(),
        }
    }
}

/// A sign-in goes alone: a provider can give the key again that it is just asked to end.
static KEYS: RwLock<()> = RwLock::const_new(());
/// The sign-in that the user cancelled last.
static CANCELLED: Mutex<String> = Mutex::new(String::new());

/// Takes the key of a sign-in that the user finished in the browser into use. When the user
/// cancelled it, or something fails, nothing changes, and `end_keys` ends the new key.
pub(crate) async fn finish_login(client: &impl Backend, params: &Value) -> Result<bool, CallError> {
    let request = rpc::FinishChatLogin {
        id: field(params, "id")?,
        profile: field(params, "profile")?,
        workspace_id: field(params, "workspaceId")?,
        funding: field(params, "funding")?,
    };
    let id = request.id.clone();
    let account: String = field(params, "account")?;
    let payer = field(params, "payer")?;
    let name: Option<String> = field(params, "name")?;
    let issuer = issuer(request.profile.provider)?.to_owned();
    let _alone = KEYS.write().await;
    let made = ui_api::call(client, request).await?;
    let credential = Credential {
        issuer,
        token: made.key.into(),
    };
    let person = format!("{}-{}", credential.issuer, made.account_id);
    let used = blocking(move || {
        let used = if !made.active {
            Err(Text::AccountSignInEnded.into())
        } else if account != person {
            Err("The sign-in is another person's.".into())
        } else if *CANCELLED.lock().unwrap_or_else(PoisonError::into_inner) == id {
            Ok(false)
        } else {
            chat_host::keep_sign_in(account, name.clone(), payer, credential.clone())
                .map(|()| true)
                .map_err(Message::from)
        };
        if used != Ok(true) {
            chat_host::give_up_key(GivenUp { credential, name })?;
        }
        used
    });
    Ok(used.await?)
}

/// Comes too late when the key is in use already.
pub(crate) async fn cancel_login(client: &impl Backend, params: &Value) -> Result<(), CallError> {
    let id: String = field(params, "id")?;
    CANCELLED
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone_from(&id);
    if let Some((provider, key)) = ui_api::call(client, rpc::CancelChatLogin { id }).await? {
        let credential = Credential {
            issuer: issuer(provider)?.to_owned(),
            token: key.into(),
        };
        let key = GivenUp {
            credential,
            name: None,
        };
        blocking(move || chat_host::give_up_key(key)).await?;
    }
    Ok(())
}

/// The ways to pay that have a key here, and first the one that pays.
pub(crate) async fn payers() -> Result<Vec<String>, CallError> {
    Ok(blocking(chat_host::payers).await?)
}

pub(crate) async fn use_payer(params: &Value) -> Result<(), CallError> {
    let payer = field(params, "payer")?;
    Ok(blocking(move || chat_host::use_payer(payer)).await?)
}

pub(crate) async fn remove_payer(params: &Value) -> Result<(), CallError> {
    let payer: String = field(params, "payer")?;
    Ok(blocking(move || chat_host::remove_payer(&payer)).await?)
}

pub(crate) async fn balance(
    client: &impl Backend,
    params: &Value,
) -> Result<Option<AccountBalance>, CallError> {
    let payer: String = field(params, "payer")?;
    let credential =
        blocking(move || Ok::<_, Message>(chat_host::payer_credential(&payer))).await?;
    let Some(Credential { issuer, token }) = credential else {
        return Ok(None);
    };
    let provider = provider(&issuer);
    let key = token.to_string();
    ui_api::call(client, rpc::GetChatBalance { provider, key }).await
}

/// Ends the given-up keys that no reply can be using. What fails is tried again
/// with the next start while somebody is signed in, and comes back the first time.
pub(crate) async fn end_keys(client: &impl Backend) -> Result<Vec<KeyLeft>, CallError> {
    let mut left = Vec::new();
    for key in blocking(|| Ok::<_, Message>(chat_host::keys_to_end())).await? {
        let _keys = KEYS.read().await;
        let place = KeyLeft::of(&key);
        let ended = end_key(client, &key.credential).await;
        if blocking(move || chat_host::key_ended(&key.credential, ended)).await?
            && !left.contains(&place)
        {
            left.push(place);
        }
    }
    Ok(left)
}

/// One that is in use again since it was given up stays.
async fn end_key(client: &impl Backend, credential: &Credential) -> bool {
    let one = credential.clone();
    match blocking(move || chat_host::holds_key(&one)).await {
        Ok(false) => {}
        held => return held.is_ok(),
    }
    let provider = provider(&credential.issuer);
    let key = credential.token.to_string();
    let ended = ui_api::call(client, rpc::EndChatKey { provider, key }).await;
    if ended.is_err() {
        tracing::warn!("A key of the chat could not be ended at its provider");
    }
    ended.is_ok()
}

/// The user is out in any case. Tells where a key may still work.
pub(crate) async fn sign_out(client: &impl Backend) -> Result<Vec<KeyLeft>, CallError> {
    let mut ending = tokio::task::JoinSet::new();
    let keys = blocking(chat_host::forget_sign_in).await?;
    let _keys = KEYS.read().await;
    for key in keys.clone() {
        let client = client.clone();
        ending.spawn(async move {
            let ended = end_key(&client, &key.credential).await;
            (!ended).then(|| KeyLeft::of(&key))
        });
    }
    let mut left: Vec<_> = ending.join_all().await.into_iter().flatten().collect();
    left.sort_by(|one, other| {
        let order = |key: &KeyLeft| (key.provider as u8, key.account.clone());
        order(one).cmp(&order(other))
    });
    left.dedup();
    // Not before the providers have answered: the app may end until then.
    blocking(move || chat_host::forget_keys(&keys)).await?;
    Ok(left)
}

fn provider(issuer: &str) -> ServiceProvider {
    match issuer {
        "phala" => ServiceProvider::Phala,
        _ => ServiceProvider::Redpill,
    }
}

/// The service's name for who gave the key.
fn issuer(provider: ServiceProvider) -> Result<&'static str, String> {
    match provider {
        ServiceProvider::Phala => Ok("phala"),
        ServiceProvider::Redpill => Ok("redpill"),
        ServiceProvider::Custom => Err("The chat needs an account of Phala or RedPill.".into()),
    }
}

#[cfg(test)]
mod tests {
    use chat_host::{Opened, KEY_SERVICE};
    use desktop_core::protocol::Command;
    use serde_json::json;
    use sha2::{Digest, Sha256};

    use super::*;

    /// Makes the keys that a sign-in is named after: `<key>:<user>`.
    #[derive(Clone, Default)]
    struct Runtime {
        ended: Arc<Mutex<Vec<String>>>,
        refuses: bool,
        /// Makes no key before this lets it.
        gate: Arc<tokio::sync::RwLock<()>>,
    }

    impl Backend for Runtime {
        async fn execute(&self, command: Command) -> Result<Value, CallError> {
            match command {
                Command::FinishChatLogin { id, .. } => {
                    let _open = self.gate.read().await;
                    let (key, user) = id.split_once(':').unwrap();
                    Ok(json!({ "key": key, "accountId": user, "active": true }))
                }
                // The answer with the key was on its way.
                Command::CancelChatLogin { id } => Ok(match id.strip_prefix("late:") {
                    Some(key) => json!(["phala", key]),
                    None => Value::Null,
                }),
                Command::EndChatKey { .. } if self.refuses => {
                    Err(CallError::Local("The provider is away.".into()))
                }
                Command::EndChatKey { key, .. } => {
                    self.ended.lock().unwrap().push(key);
                    Ok(Value::Null)
                }
                _ => unreachable!(),
            }
        }
    }

    /// One for all: the sign-in is the app's.
    #[test]
    fn a_sign_in_that_does_not_count_changes_nothing_and_its_key_ends() {
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(sign_ins());
    }

    async fn sign_ins() {
        let login = |provider: &str, id: &str, payer: &str| {
            json!({
                "id": id, "account": format!("{provider}-1"), "name": "Alex", "payer": payer,
                "profile": { "id": "chat", "name": "", "provider": provider, "remoteUrl": "" },
            })
        };
        let runtime = Runtime::default();
        let ended = || std::mem::take(&mut *runtime.ended.lock().unwrap());
        let first = login("redpill", "first:1", "1/credits");
        assert!(finish_login(&runtime, &first).await.unwrap());

        // Cancelled while the key was being made.
        let cancelled = async |id: &'static str, payer: &'static str| {
            let closed = runtime.gate.write().await;
            let (client, params) = (runtime.clone(), login("redpill", id, payer));
            let finishing = tokio::spawn(async move { finish_login(&client, &params).await });
            tokio::task::yield_now().await;
            cancel_login(&runtime, &json!({ "id": id })).await.unwrap();
            drop(closed);
            finishing.await.unwrap().unwrap()
        };
        assert!(!cancelled("second:1", "2/credits").await);
        assert_eq!(payers().await.unwrap(), ["1/credits"]);
        assert!(end_keys(&runtime).await.unwrap().is_empty());
        assert_eq!(ended(), ["second"]);
        // The provider gave the key again that is in use.
        assert!(!cancelled("first:1", "1/credits").await);
        assert!(end_keys(&runtime).await.unwrap().is_empty());
        assert!(ended().is_empty());

        // The page names another person than the one who signed in.
        let other = login("redpill", "third:2", "1/credits");
        assert!(finish_login(&runtime, &other).await.is_err());
        let other = login("phala", "fourth:2", "team/credits");
        assert!(finish_login(&runtime, &other).await.is_err());
        assert_eq!(payers().await.unwrap(), ["1/credits"]);
        let away = Runtime {
            refuses: true,
            ..runtime.clone()
        };
        let left = |provider, account: Option<&str>| KeyLeft {
            provider,
            account: account.map(str::to_owned),
        };
        let both = [
            left(ServiceProvider::Redpill, Some("Alex")),
            left(ServiceProvider::Phala, Some("Alex")),
        ];
        assert_eq!(end_keys(&away).await.unwrap(), both);
        assert!(end_keys(&away).await.unwrap().is_empty());
        assert!(end_keys(&runtime).await.unwrap().is_empty());
        assert_eq!(ended(), ["third", "fourth"]);

        assert!(sign_out(&runtime).await.unwrap().is_empty());
        assert_eq!(ended(), ["first"]);
        // A sign-in was still open, and its key comes after the sign-out.
        let late = json!({ "id": "late:fifth" });
        let phala = left(ServiceProvider::Phala, None);
        cancel_login(&runtime, &late).await.unwrap();
        assert_eq!(end_keys(&away).await.unwrap(), [phala.clone()]);
        assert_eq!(json!(phala), json!({ "provider": "phala" }));
        // Nobody is signed in who could sign out later, so it does not stay.
        assert!(end_keys(&runtime).await.unwrap().is_empty());
        assert!(ended().is_empty());
        assert!(payers().await.unwrap().is_empty());

        // One account after another at the same provider, and none of their keys can be ended.
        assert!(finish_login(&runtime, &first).await.unwrap());
        let mut second = login("redpill", "sixth:2", "1/credits");
        second["account"] = json!("redpill-2");
        second["name"] = json!("Sam");
        assert!(finish_login(&runtime, &second).await.unwrap());
        let names = json!(sign_out(&away).await.unwrap());
        assert_eq!(
            names,
            json!([{ "provider": "redpill", "account": "Alex" }, { "provider": "redpill", "account": "Sam" }])
        );
        assert!(end_keys(&runtime).await.unwrap().is_empty());
        assert!(ended().is_empty());
    }

    /// The system's own store, with a throwaway account that is gone after it:
    /// `cargo test --lib -- --ignored system_credential_store`. For CI and
    /// containers, not for a machine whose key store somebody uses.
    #[test]
    #[ignore = "uses the system's credential store"]
    fn the_system_credential_store_keeps_a_key() {
        struct Cleared<'a>(&'a SealedValues, &'a str);
        impl Drop for Cleared<'_> {
            fn drop(&mut self) {
                let _ = self.0.clear(self.1);
            }
        }
        let temp = tempfile::tempdir().unwrap();
        let account = format!("test-{}", std::process::id());
        let store = credential_store().expect("a credential store");
        let values = |store: &Arc<CredentialStore>| {
            let store = store.clone();
            SealedValues::new(temp.path().join("chats"), move || Some(store.clone()))
        };
        let ready = |items: &[(&str, &str)]| Opened::Ready {
            items: items
                .iter()
                .map(|(key, data)| (key.to_string(), data.to_string()))
                .collect(),
            unreadable: 0,
        };
        let first = values(&store);
        let cleared = Cleared(&first, &account);
        assert_eq!(first.open(&account).unwrap(), ready(&[]));
        first.set(&account, "one", "text").unwrap();
        let again = values(&credential_store().unwrap());
        assert_eq!(again.open(&account).unwrap(), ready(&[("one", "text")]));
        let name = hex::encode(Sha256::digest(&account));
        let entry = store.build(KEY_SERVICE, &name, None).unwrap();
        assert!(entry.get_password().is_ok());
        drop(cleared);
        assert!(matches!(
            entry.get_password(),
            Err(keyring_core::Error::NoEntry)
        ));
    }
}
