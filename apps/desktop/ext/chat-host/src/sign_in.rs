//! The sign-in of the chat: a key of its own. It is sealed like the chat's other
//! secrets, and never goes to TypeScript. Everything here may wait for the
//! system's key store.

use std::sync::{Mutex, PoisonError};

use chat_channel::Credential;

use crate::{sealed_values::Opened, values::values};

/// Its place among the sealed values. TypeScript cannot ask for this one.
pub(crate) const PLACE: &str = "chat sign-in";
const CREDENTIAL: &str = "credential";

/// The sign-in of this app now.
pub enum SignIn {
    In(Credential),
    Out,
    /// The system's key store does not give it now. Trying again may help.
    Locked,
}

/// What this run of the app knows. Without a key store it is all there is.
static HELD: Mutex<Option<Credential>> = Mutex::new(None);

fn hold(credential: Option<Credential>) {
    *HELD.lock().unwrap_or_else(PoisonError::into_inner) = credential;
}

pub(crate) fn sign_in() -> SignIn {
    if let Some(credential) = &*HELD.lock().unwrap_or_else(PoisonError::into_inner) {
        return SignIn::In(credential.clone());
    }
    let values = match values() {
        Ok(Some(values)) => values,
        Ok(None) => return nobody(),
        Err(_) => return SignIn::Locked,
    };
    let items = match values.open(PLACE) {
        Ok(Opened::Ready { items, .. }) => items,
        Ok(Opened::StoreUnavailable | Opened::KeyMissing) => return SignIn::Out,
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

/// Keeps the key of a sign-in that the user finished. Without a key store it
/// stays until the app ends.
pub fn keep_sign_in(credential: Credential) -> Result<(), String> {
    let kept = serde_json::to_string(&credential).map_err(|error| error.to_string())?;
    hold(Some(credential));
    let Some(values) = values()? else {
        return Ok(());
    };
    let failed = |error| format!("The sign-in could not be saved: {error}");
    let mut opened = values.open(PLACE).map_err(failed)?;
    if opened == Opened::KeyMissing {
        values.clear(PLACE).map_err(failed)?;
        opened = values.open(PLACE).map_err(failed)?;
    }
    if let Opened::Ready { .. } = opened {
        values.set(PLACE, CREDENTIAL, &kept).map_err(failed)?;
    }
    Ok(())
}

/// Signs out on this device, and tells what the sign-in was.
pub fn forget_sign_in() -> Result<SignIn, String> {
    let left = sign_in();
    hold(None);
    if let Some(values) = values()? {
        values
            .clear(PLACE)
            .map_err(|error| format!("The sign-in could not be deleted: {error}"))?;
    }
    Ok(left)
}

#[cfg(not(feature = "test-root"))]
fn nobody() -> SignIn {
    SignIn::Out
}

/// A test without the app's own host has the sign-in in CHAT_TEST_SIGN_IN.
#[cfg(feature = "test-root")]
fn nobody() -> SignIn {
    let credential = std::env::var("CHAT_TEST_SIGN_IN").ok();
    credential
        .and_then(|json| serde_json::from_str(&json).ok())
        .map_or(SignIn::Out, SignIn::In)
}
