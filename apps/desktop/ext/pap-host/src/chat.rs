//! What the chat needs of the desktop: where its secrets are kept, and the background
//! service, which asks the providers for its sign-in.

use std::{future::Future, pin::Pin, sync::Arc};

use chat_host::{
    account::{self, Finished, KeyLeft, Login, Made},
    Credential, SealedValues,
};
use desktop_core::{
    client::CallError,
    contracts::{AccountBalance, ServiceProvider},
    protocol::rpc,
    text::Text,
    ui_api::{self, Backend},
};
use keyring_core::CredentialStore;
use serde_json::Value;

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

pub(crate) async fn finish_login(client: &impl Backend, params: &Value) -> Result<bool, CallError> {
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

pub(crate) async fn cancel_login(client: &impl Backend, params: &Value) -> Result<(), CallError> {
    let id: String = field(params, "id")?;
    let request = rpc::CancelChatLogin { id: id.clone() };
    account::cancel_login(id, async {
        let late = ui_api::call(client, request).await?;
        let late = late.map(|(provider, key)| Ok::<_, String>(credential(issuer(provider)?, key)));
        Ok::<_, CallError>(late.transpose()?)
    })
    .await
}

pub(crate) async fn balance(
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

pub(crate) async fn end_keys(client: &impl Backend) -> Result<Vec<KeyLeft>, CallError> {
    Ok(account::end_keys(ends(client)).await?)
}

pub(crate) async fn sign_out(client: &impl Backend) -> Result<Vec<KeyLeft>, CallError> {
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
