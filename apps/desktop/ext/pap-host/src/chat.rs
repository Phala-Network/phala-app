//! What the chat needs of the desktop: where its secrets are kept, and the background
//! service, which asks the providers for its sign-in.

use std::{future::Future, pin::Pin, sync::Arc};

use chat_host::{
    account::{self, Finished, KeyLeft, Login, Made},
    Credential, SealedValues,
};
use desktop_core::{
    brand::{APP_IDENTIFIER, TRIAL},
    client::CallError,
    contracts::{AccountBalance, ServiceProvider},
    protocol::rpc,
    text::Text,
    ui_api::{self, Backend},
};
use keyring_core::CredentialStore;
use nsh_core::prelude::*;
use serde_json::{json, Value};

use crate::{field, file_dialog, host, pdf, reply, runtime, save, shown, FAILED, INVALID};

pub(crate) fn register(registry: &mut Registry) {
    chat_host::keep_values_with(values);
    registry.module::<PapChat>();
}

/// What the chat asks the desktop for.
#[module]
pub struct PapChat;

#[module]
impl PapChat {
    /// Runs one of the sign-in's commands with JSON parameters, and answers as `PapHost.call`.
    pub async fn call(method: String, params_json: String) -> Result<String, String> {
        let params: Value = serde_json::from_str(&params_json).map_err(|_| INVALID)?;
        let result = runtime()?
            .spawn(async move { run(&method, params).await })
            .await
            .map_err(|_| FAILED)?;
        Ok(reply(result))
    }

    /// The pages of a PDF as a JSON array of reports, until their text is longer than `room` bytes.
    pub async fn read_pdf(file: Vec<u8>, room: u32) -> Result<String, String> {
        let work = runtime()?.spawn(pdf::read(file, room));
        work.await.map_err(|_| FAILED)?
    }

    /// The picture with at most `side` pixels on its longer side.
    pub async fn shrink_picture(file: Vec<u8>, side: u32) -> Result<Vec<u8>, String> {
        let work = runtime()?.spawn(pdf::shrink(file, side));
        work.await.map_err(|_| FAILED)?
    }

    /// Saves a file where the user chooses. False when they cancel.
    pub async fn save_file(name: String, content: Vec<u8>) -> Result<bool, String> {
        let saved = save(file_dialog().file_name(name), content).await;
        saved.map_err(|error| shown(&error))
    }
}

async fn run(name: &str, params: Value) -> Result<Value, CallError> {
    let client = host().await.0;
    match name {
        "chat_sign_in" => return Ok(json!(finish_login(&client, &params).await?)),
        "chat_cancel_sign_in" => cancel_login(&client, &params).await?,
        "chat_payers" => return Ok(json!(account::payers().await?)),
        "chat_use_payer" => account::use_payer(field(&params, "payer")?).await?,
        "chat_remove_payer" => account::remove_payer(field(&params, "payer")?).await?,
        "chat_balance" => return Ok(json!(balance(&client, &params).await?)),
        "chat_end_keys" => return Ok(json!(end_keys(&client).await?)),
        "chat_sign_out" => return Ok(json!(sign_out(&client).await?)),
        _ => return Err(INVALID.into()),
    }
    Ok(Value::Null)
}

/// Where the chat keeps what only this device has.
fn values() -> Result<SealedValues, String> {
    let dir = desktop_core::paths::app_data_dir()?.join("chats");
    let values = SealedValues::new(dir, credential_store);
    Ok(if TRIAL {
        values.with_key_service(APP_IDENTIFIER)
    } else {
        values
    })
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

async fn finish_login(client: &impl Backend, params: &Value) -> Result<bool, CallError> {
    let login = Login {
        id: field(params, "id")?,
        account: field(params, "account")?,
        name: field(params, "name")?,
        payer: field(params, "payer")?,
    };
    let request = rpc::FinishChatLogin {
        id: login.id.clone(),
        profile: field(params, "profile")?,
        workspace_id: field(params, "workspaceId")?,
        funding: field(params, "funding")?,
    };
    let issuer = issuer(request.profile.provider)?;
    let making = async {
        let made = ui_api::call(client, request).await?;
        Ok::<_, CallError>(Made {
            credential: credential(issuer, made.key),
            account_id: made.account_id,
            active: made.active,
        })
    };
    match account::finish_login(login, making).await? {
        Finished::InUse => Ok(true),
        Finished::Cancelled => Ok(false),
        Finished::Ended => Err(CallError::Local(Text::AccountSignInEnded.into())),
    }
}

async fn cancel_login(client: &impl Backend, params: &Value) -> Result<(), CallError> {
    let id: String = field(params, "id")?;
    let request = rpc::CancelChatLogin { id: id.clone() };
    account::cancel_login(id, async {
        let late = ui_api::call(client, request).await?;
        let late = late.map(|(provider, key)| Ok::<_, String>(credential(issuer(provider)?, key)));
        Ok::<_, CallError>(late.transpose()?)
    })
    .await
}

async fn balance(
    client: &impl Backend,
    params: &Value,
) -> Result<Option<AccountBalance>, CallError> {
    let Some(credential) = account::payer_credential(field(params, "payer")?).await? else {
        return Ok(None);
    };
    let provider = provider(&credential.issuer);
    let key = credential.token.to_string();
    ui_api::call(client, rpc::GetChatBalance { provider, key }).await
}

async fn end_keys(client: &impl Backend) -> Result<Vec<KeyLeft>, CallError> {
    Ok(account::end_keys(ends(client)).await?)
}

async fn sign_out(client: &impl Backend) -> Result<Vec<KeyLeft>, CallError> {
    Ok(account::sign_out(ends(client)).await?)
}

/// Asks the provider of a key to end it.
fn ends<B: Backend>(
    client: &B,
) -> impl Fn(Credential) -> Pin<Box<dyn Future<Output = bool> + Send>> + Clone + Send + Sync + 'static
{
    let client = client.clone();
    move |credential| {
        let client = client.clone();
        Box::pin(async move {
            let provider = provider(&credential.issuer);
            let key = credential.token.to_string();
            ui_api::call(&client, rpc::EndChatKey { provider, key })
                .await
                .is_ok()
        })
    }
}

fn credential(issuer: &str, key: String) -> Credential {
    Credential {
        issuer: issuer.to_owned(),
        token: key.into(),
    }
}

fn issuer(provider: ServiceProvider) -> Result<&'static str, String> {
    let issuer = provider.issuer();
    issuer.ok_or_else(|| "The chat needs an account of Phala or RedPill.".into())
}

fn provider(issuer: &str) -> ServiceProvider {
    ServiceProvider::of_issuer(issuer).unwrap_or(ServiceProvider::Redpill)
}

#[cfg(test)]
mod tests {
    use chat_host::{Opened, KEY_SERVICE};
    use sha2::{Digest, Sha256};

    use super::*;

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
