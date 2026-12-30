//! The sign-in of the chat: a key of its own. It is sealed like the chat's other
//! secrets, and never goes to TypeScript. Everything here may wait for the
//! system's key store.

use std::sync::{Mutex, PoisonError};

use chat_channel::Credential;
use serde::{Deserialize, Serialize};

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

/// A sign-in and the account it is for, as the app names it.
#[derive(Clone, Serialize, Deserialize)]
struct Kept {
    account: String,
    credential: Credential,
}

/// What this run of the app knows. Without a key store it is all there is.
static HELD: Mutex<Option<Kept>> = Mutex::new(None);

fn hold(kept: Option<Kept>) {
    *HELD.lock().unwrap_or_else(PoisonError::into_inner) = kept;
}

/// The sign-in, if it is this account's. What a page of another account still
/// asks for goes nowhere: the answer would not be about its chats.
pub(crate) fn sign_in_of(account: &str) -> SignIn {
    match sign_in() {
        Ok(kept) if kept.account == account => SignIn::In(kept.credential),
        Ok(_) => SignIn::Out,
        Err(none) => none,
    }
}

fn sign_in() -> Result<Kept, SignIn> {
    if let Some(kept) = &*HELD.lock().unwrap_or_else(PoisonError::into_inner) {
        return Ok(kept.clone());
    }
    let values = match values() {
        Ok(Some(values)) => values,
        Ok(None) => return nobody().ok_or(SignIn::Out),
        Err(_) => return Err(SignIn::Locked),
    };
    let items = match values.open(PLACE) {
        Ok(Opened::Ready { items, .. }) => items,
        Ok(Opened::StoreUnavailable | Opened::KeyMissing) => return Err(SignIn::Out),
        _ => return Err(SignIn::Locked),
    };
    let kept = items.into_iter().find(|(key, _)| key == CREDENTIAL);
    let kept: Kept = kept
        .and_then(|(_, kept)| serde_json::from_str(&kept).ok())
        .ok_or(SignIn::Out)?;
    hold(Some(kept.clone()));
    Ok(kept)
}

/// Keeps the key of a sign-in that the user finished, for this account alone. Without a key store it
/// stays until the app ends.
pub fn keep_sign_in(account: String, credential: Credential) -> Result<(), String> {
    let next = Kept {
        account,
        credential,
    };
    let kept = serde_json::to_string(&next).map_err(|error| error.to_string())?;
    hold(Some(next));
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
    let left = sign_in().map_or_else(|none| none, |kept| SignIn::In(kept.credential));
    hold(None);
    if let Some(values) = values()? {
        values
            .clear(PLACE)
            .map_err(|error| format!("The sign-in could not be deleted: {error}"))?;
    }
    Ok(left)
}

#[cfg(not(feature = "test-root"))]
fn nobody() -> Option<Kept> {
    None
}

/// A test without the app's own host has the sign-in in CHAT_TEST_SIGN_IN.
#[cfg(feature = "test-root")]
fn nobody() -> Option<Kept> {
    serde_json::from_str(&std::env::var("CHAT_TEST_SIGN_IN").ok()?).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_page_of_another_account_gets_no_sign_in() {
        let credential = |token: &str| Credential {
            issuer: "phala".to_owned(),
            token: token.to_owned().into(),
        };
        let token = |account| match sign_in_of(account) {
            SignIn::In(credential) => Some(credential.token.to_string()),
            _ => None,
        };
        keep_sign_in("one".to_owned(), credential("first")).unwrap();
        assert_eq!(token("one").as_deref(), Some("first"));
        // The page of the first account is still there for a moment.
        keep_sign_in("two".to_owned(), credential("second")).unwrap();
        assert_eq!(token("one"), None);
        assert_eq!(token("two").as_deref(), Some("second"));
    }
}
