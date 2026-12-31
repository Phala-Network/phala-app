//! What the chat needs of the desktop: where its secrets are kept, and its
//! sign-in, with keys of its own apart from the profiles.

use std::{sync::Arc, time::Duration};

use chat_host::{Credential, SealedValues};
use desktop_core::{
    client::CallError,
    contracts::{AccountBalance, ServiceProvider},
    protocol::rpc,
    ui_api::{self, blocking, Backend},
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

/// Takes the key of a sign-in that the user finished in the browser.
pub(crate) async fn finish_login(client: &impl Backend, params: &Value) -> Result<(), CallError> {
    let request = rpc::FinishChatLogin {
        id: field(params, "id")?,
        profile: field(params, "profile")?,
        workspace_id: field(params, "workspaceId")?,
        funding: field(params, "funding")?,
    };
    let account = field(params, "account")?;
    let payer = field(params, "payer")?;
    let provider = request.profile.provider;
    let token = ui_api::call(client, request).await?;
    let credential = Credential {
        issuer: issuer(provider)?.to_owned(),
        token: token.into(),
    };
    blocking(move || chat_host::keep_sign_in(account, payer, credential)).await?;
    end_keys_later(client);
    Ok(())
}

/// The ways to pay that have a key here, and first the one that pays.
pub(crate) async fn payers(client: &impl Backend) -> Result<Vec<String>, CallError> {
    let payers = blocking(chat_host::payers).await?;
    let client = client.clone();
    tokio::spawn(async move { end_keys(&client).await });
    Ok(payers)
}

pub(crate) async fn use_payer(params: &Value) -> Result<(), CallError> {
    let payer = field(params, "payer")?;
    Ok(blocking(move || chat_host::use_payer(payer)).await?)
}

pub(crate) async fn remove_payer(client: &impl Backend, params: &Value) -> Result<(), CallError> {
    let payer: String = field(params, "payer")?;
    blocking(move || chat_host::remove_payer(&payer)).await?;
    end_keys_later(client);
    Ok(())
}

pub(crate) async fn balance(
    client: &impl Backend,
    params: &Value,
) -> Result<Option<AccountBalance>, CallError> {
    let payer: String = field(params, "payer")?;
    let credential = blocking(move || Ok(chat_host::payer_credential(&payer))).await?;
    let Some(Credential { issuer, token }) = credential else {
        return Ok(None);
    };
    let provider = provider(&issuer);
    let key = token.to_string();
    ui_api::call(client, rpc::GetChatBalance { provider, key }).await
}

/// Ends the given-up keys once no reply can be using them.
fn end_keys_later(client: &impl Backend) {
    let client = client.clone();
    tokio::spawn(async move {
        tokio::time::sleep(chat_host::LAST_REPLY + Duration::from_secs(1)).await;
        end_keys(&client).await;
    });
}

/// Ends those whose time has come. What fails is tried again with the next start.
async fn end_keys(client: &impl Backend) {
    for credential in blocking(|| Ok(chat_host::keys_to_end()))
        .await
        .unwrap_or_default()
    {
        if end_key(client, &credential).await {
            if let Err(error) = blocking(move || chat_host::key_ended(&credential)).await {
                tracing::warn!("A key that has ended is still kept: {error}");
            }
        }
    }
}

async fn end_key(client: &impl Backend, Credential { issuer, token }: &Credential) -> bool {
    let provider = provider(issuer);
    let key = token.to_string();
    let ended = ui_api::call(client, rpc::EndChatKey { provider, key }).await;
    if ended.is_err() {
        tracing::warn!("A key of the chat could not be ended at its provider");
    }
    ended.is_ok()
}

pub(crate) async fn sign_out(client: &impl Backend) -> Result<(), CallError> {
    // The user is out in any case. A key that stays can be deleted at the provider.
    for credential in blocking(chat_host::forget_sign_in).await? {
        end_key(client, &credential).await;
    }
    Ok(())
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
