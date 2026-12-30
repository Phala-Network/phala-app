//! The sign-in of the chat: a key of its own, apart from the profiles. It is
//! sealed like the chat's other secrets, and never goes to the renderer.

use std::sync::{Mutex, PoisonError};

use chat_host::{Credential, SignIn};
use desktop_core::{
    client::CallError,
    contracts::ServiceProvider,
    protocol::rpc,
    ui_api::{self, blocking, Backend},
};
use serde_json::Value;

use crate::{field, sealed_values::Opened, values};

/// Its place among the sealed values. The renderer cannot ask for this one.
pub(crate) const SIGN_IN: &str = "chat sign-in";
const CREDENTIAL: &str = "credential";

/// What this run of the app knows. Without a key store it is all there is.
static HELD: Mutex<Option<Credential>> = Mutex::new(None);

fn hold(credential: Option<Credential>) {
    *HELD.lock().unwrap_or_else(PoisonError::into_inner) = credential;
}

/// May wait for the system's key store.
pub(crate) fn sign_in() -> SignIn {
    if let Some(credential) = &*HELD.lock().unwrap_or_else(PoisonError::into_inner) {
        return SignIn::In(credential.clone());
    }
    let items = match values().map(|values| values.open(SIGN_IN)) {
        Ok(Ok(Opened::Ready { items, .. })) => items,
        Ok(Ok(Opened::StoreUnavailable | Opened::KeyMissing)) => return SignIn::Out,
        _ => return SignIn::Locked,
    };
    let kept = items.into_iter().find(|(key, _)| key == CREDENTIAL);
    match kept.and_then(|(_, kept)| serde_json::from_str::<Credential>(&kept).ok()) {
        Some(credential) => {
            hold(Some(credential.clone()));
            SignIn::In(credential)
        }
        None => SignIn::Out,
    }
}

/// Takes the key of a sign-in that the user finished in the browser.
pub(crate) async fn finish_login(client: &impl Backend, params: &Value) -> Result<(), CallError> {
    let request = rpc::FinishChatLogin {
        id: field(params, "id")?,
        profile: field(params, "profile")?,
        workspace_id: field(params, "workspaceId")?,
    };
    let provider = request.profile.provider;
    let token = ui_api::call(client, request).await?;
    let credential = Credential {
        issuer: issuer(provider)?.to_owned(),
        token: token.into(),
    };
    hold(Some(credential.clone()));
    blocking(move || {
        let kept = serde_json::to_string(&credential).map_err(|_| crate::FAILED)?;
        let values = values()?;
        let failed = |error| format!("The sign-in could not be saved: {error}");
        if let Opened::KeyMissing = values.open(SIGN_IN).map_err(failed)? {
            values.clear(SIGN_IN).map_err(failed)?;
        }
        // Without a key store it stays until the app ends.
        if let Opened::Ready { .. } = values.open(SIGN_IN).map_err(failed)? {
            values.set(SIGN_IN, CREDENTIAL, &kept).map_err(failed)?;
        }
        Ok(())
    })
    .await?;
    Ok(())
}

pub(crate) async fn sign_out(client: &impl Backend) -> Result<(), CallError> {
    let left = blocking(|| {
        let left = sign_in();
        hold(None);
        values()?
            .clear(SIGN_IN)
            .map_err(|error| format!("The sign-in could not be deleted: {error}"))?;
        Ok(left)
    })
    .await?;
    if let SignIn::In(Credential { issuer, token }) = left {
        let provider = match issuer.as_str() {
            "phala" => ServiceProvider::Phala,
            _ => ServiceProvider::Redpill,
        };
        let key = token.to_string();
        // The user is out in any case. A key that stays can be deleted at the provider.
        if ui_api::call(client, rpc::EndChatKey { provider, key })
            .await
            .is_err()
        {
            tracing::warn!("The chat's key could not be ended at its provider");
        }
    }
    Ok(())
}

/// The service's name for who gave the key.
fn issuer(provider: ServiceProvider) -> Result<&'static str, String> {
    match provider {
        ServiceProvider::Phala => Ok("phala"),
        ServiceProvider::Redpill => Ok("redpill"),
        ServiceProvider::Custom => Err("The chat needs an account of Phala or RedPill.".into()),
    }
}
