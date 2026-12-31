//! The sign-in of the chat: keys of its own, one for each way to pay. They are
//! sealed like the chat's other secrets, and never go to TypeScript. Everything here may wait for the
//! system's key store.

use std::{
    sync::{Mutex, MutexGuard, PoisonError},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use chat_channel::Credential;
use serde::{Deserialize, Serialize};

use crate::{sealed_values::Opened, values::values};

/// Its place among the sealed values. TypeScript cannot ask for this one.
pub(crate) const PLACE: &str = "chat sign-in";
const CREDENTIAL: &str = "credential";

/// The sign-in of this app now.
pub(crate) enum SignIn {
    In(Credential),
    Out,
    /// The system's key store does not give it now. Trying again may help.
    Locked,
}

/// A key, and what it pays with, as the app names that.
#[derive(Clone, Serialize, Deserialize)]
struct Held {
    payer: String,
    credential: Credential,
    /// When no reply can be using it any more, in seconds, once it does not pay.
    #[serde(default)]
    until: u64,
}

/// A key that is not used any more, until its provider has deleted it.
#[derive(Clone, Serialize, Deserialize)]
struct Dropped {
    credential: Credential,
    /// When no reply can be using it any more, in seconds.
    after: u64,
    /// The user knows that it could not be ended.
    #[serde(default)]
    told: bool,
}

/// The account, as the app names it, with a key for each way to pay that the user approved.
/// It has no name while nobody is signed in and keys are left to be ended.
#[derive(Clone, Default, Serialize, Deserialize)]
struct Kept {
    account: String,
    held: Vec<Held>,
    paying: String,
    #[serde(default)]
    dropped: Vec<Dropped>,
}

impl Kept {
    fn of(&self, payer: &str) -> Option<&Credential> {
        let held = self.held.iter().find(|held| held.payer == payer);
        held.map(|held| &held.credential)
    }

    fn holds(&self, key: &Credential) -> bool {
        let mut held = self.held.iter();
        held.any(|held| *held.credential.token == *key.token)
    }

    /// The one that pays now may do so for a reply on its way.
    fn rest(&mut self) {
        for held in &mut self.held {
            if held.payer == self.paying {
                held.until = now() + LAST_REPLY.as_secs();
            }
        }
    }

    /// Gives up the keys that do not stay.
    fn retain(&mut self, stays: impl Fn(&Held) -> bool) {
        self.rest();
        let (held, left) = self.held.drain(..).partition(stays);
        self.held = held;
        self.dropped
            .extend(left.into_iter().map(|held: Held| Dropped {
                credential: held.credential,
                after: held.until,
                told: false,
            }));
    }
}

/// Longer than any reply takes: SPEC.md in services/chat.
const LAST_REPLY: Duration = Duration::from_secs(31 * 60);

fn now() -> u64 {
    let now = SystemTime::now().duration_since(UNIX_EPOCH);
    now.unwrap_or_default().as_secs()
}

/// What this run of the app knows. Without a key store it is all there is.
static HELD: Mutex<Option<Kept>> = Mutex::new(None);
/// Given up while the sign-in could not be read, so that nobody knows whether they are in use.
static UNREAD: Mutex<Vec<Dropped>> = Mutex::new(Vec::new());
/// One change at a time, each on what the one before left.
static CHANGE: Mutex<()> = Mutex::new(());

fn unread() -> MutexGuard<'static, Vec<Dropped>> {
    UNREAD.lock().unwrap_or_else(PoisonError::into_inner)
}

fn hold(kept: Option<Kept>) {
    *HELD.lock().unwrap_or_else(PoisonError::into_inner) = kept;
}

/// The key that pays now, if the sign-in is this account's. What a page of another account still
/// asks for goes nowhere: the answer would not be about its chats.
pub(crate) fn sign_in_of(account: &str) -> SignIn {
    let kept = match sign_in() {
        Ok(kept) if kept.account == account => kept,
        Ok(_) => return SignIn::Out,
        Err(none) => return none,
    };
    kept.of(&kept.paying)
        .map_or(SignIn::Out, |credential| SignIn::In(credential.clone()))
}

fn sign_in() -> Result<Kept, SignIn> {
    if let Some(kept) = &*HELD.lock().unwrap_or_else(PoisonError::into_inner) {
        return Ok(kept.clone());
    }
    if let Some(kept) = of_test() {
        return Ok(kept);
    }
    let values = match values() {
        Ok(Some(values)) => values,
        Ok(None) => return Err(SignIn::Out),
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

/// Without a key store it stays until the app ends.
fn keep(mut next: Kept) -> Result<(), String> {
    // A provider can give a key again. In use it is not given up any more.
    let dropped = std::mem::take(&mut next.dropped).into_iter();
    next.dropped = dropped.filter(|one| !next.holds(&one.credential)).collect();
    save(&next)?;
    hold(Some(next));
    Ok(())
}

fn save(kept: &Kept) -> Result<(), String> {
    let kept = serde_json::to_string(kept).map_err(|error| error.to_string())?;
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

/// The sign-in now, or none, to be changed. Its keys cannot be ended without being read.
fn sign_in_or_none() -> Result<Kept, String> {
    match sign_in() {
        Ok(kept) => Ok(kept),
        Err(SignIn::Locked) => Err("The sign-in before cannot be read now.".to_owned()),
        Err(_) => Ok(Kept::default()),
    }
}

fn change(make: impl FnOnce(&mut Kept) -> Result<(), String>) -> Result<(), String> {
    let _one = CHANGE.lock().unwrap_or_else(PoisonError::into_inner);
    let mut kept = sign_in().map_err(|_| "The sign-in cannot be read now.")?;
    make(&mut kept)?;
    keep(kept)
}

/// Takes the key of a sign-in that the user finished into use, for this account alone. The same
/// account keeps the keys of its other ways to pay.
pub fn keep_sign_in(account: String, payer: String, credential: Credential) -> Result<(), String> {
    let _one = CHANGE.lock().unwrap_or_else(PoisonError::into_inner);
    let mut kept = sign_in_or_none()?;
    let same = kept.account == account;
    kept.retain(|held| same && held.payer != payer);
    kept.account = account;
    kept.paying.clone_from(&payer);
    kept.held.push(Held {
        payer,
        credential,
        until: 0,
    });
    keep(kept)
}

/// Gives up a key that was made and is not taken into use, unless it was here before.
pub fn give_up_key(credential: Credential) -> Result<(), String> {
    let _one = CHANGE.lock().unwrap_or_else(PoisonError::into_inner);
    let Ok(mut kept) = sign_in_or_none() else {
        unread().push(Dropped {
            credential,
            after: 0,
            told: false,
        });
        return Ok(());
    };
    let mut dropped = kept.dropped.iter();
    if kept.holds(&credential) || dropped.any(|one| *one.credential.token == *credential.token) {
        return Ok(());
    }
    kept.dropped.push(Dropped {
        credential,
        after: 0,
        told: false,
    });
    let saved = save(&kept);
    // To be ended it does not need to be saved.
    hold(Some(kept));
    saved
}

/// Whether a key is in use here.
pub fn holds_key(key: &Credential) -> Result<bool, String> {
    Ok(sign_in_or_none()?.holds(key))
}

/// The ways to pay that have a key here, and first the one that pays.
pub fn payers() -> Result<Vec<String>, String> {
    let kept = match sign_in() {
        Ok(kept) => kept,
        Err(SignIn::Locked) => return Err("The sign-in cannot be read now.".to_owned()),
        Err(_) => return Ok(Vec::new()),
    };
    let mut payers: Vec<_> = kept.held.into_iter().map(|held| held.payer).collect();
    payers.sort_by_key(|payer| *payer != kept.paying);
    Ok(payers)
}

/// The key of one way to pay, to ask the provider what is left of it.
pub fn payer_credential(payer: &str) -> Option<Credential> {
    sign_in().ok()?.of(payer).cloned()
}

/// From the next request on. What runs goes on with the key it began with.
pub fn use_payer(payer: String) -> Result<(), String> {
    change(|kept| {
        kept.of(&payer).ok_or("There is no key for it.")?;
        kept.rest();
        kept.paying = payer;
        Ok(())
    })
}

/// Gives up the key of a way to pay that does not pay now.
pub fn remove_payer(payer: &str) -> Result<(), String> {
    change(|kept| {
        if kept.paying == payer {
            return Err("It pays now.".to_owned());
        }
        kept.retain(|held| held.payer != payer);
        Ok(())
    })
}

/// The given-up keys that no reply can be using any more.
pub fn keys_to_end() -> Vec<Credential> {
    let mut dropped = sign_in().map_or_else(|_| Vec::new(), |kept| kept.dropped);
    dropped.extend(unread().iter().cloned());
    let due = dropped.into_iter().filter(|one| one.after <= now());
    due.map(|one| one.credential).collect()
}

/// Forgets a given-up key that its provider has deleted. Of another one it tells
/// whether the user does not know yet that it is left.
pub fn key_ended(key: &Credential, ended: bool) -> Result<bool, String> {
    let this = |one: &Dropped| *one.credential.token == *key.token;
    let mut news = false;
    let mut update = |dropped: &mut Vec<Dropped>| {
        dropped.retain(|one| !(ended && this(one)));
        for one in dropped.iter_mut().filter(|one| this(one)) {
            news = !one.told;
            one.told = true;
        }
    };
    let mut unread = unread();
    if unread.iter().any(this) {
        update(&mut unread);
    } else {
        drop(unread);
        change(|kept| {
            update(&mut kept.dropped);
            Ok(())
        })?;
    }
    Ok(news)
}

/// Signs out on this device, and tells every key there was.
pub fn forget_sign_in() -> Result<Vec<Credential>, String> {
    let _one = CHANGE.lock().unwrap_or_else(PoisonError::into_inner);
    let left = sign_in().map_or_else(
        |_| Vec::new(),
        |kept| {
            let held = kept.held.into_iter().map(|held| held.credential);
            held.chain(kept.dropped.into_iter().map(|one| one.credential))
                .collect()
        },
    );
    hold(None);
    if let Some(values) = values()? {
        values
            .clear(PLACE)
            .map_err(|error| format!("The sign-in could not be deleted: {error}"))?;
    }
    Ok(left)
}

#[cfg(not(feature = "test-root"))]
fn of_test() -> Option<Kept> {
    None
}

/// A test can have the sign-in in CHAT_TEST_SIGN_IN, as it is kept.
#[cfg(feature = "test-root")]
fn of_test() -> Option<Kept> {
    serde_json::from_str(&std::env::var("CHAT_TEST_SIGN_IN").ok()?).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One for all: the sign-in is the app's.
    #[test]
    fn each_way_to_pay_has_its_key_and_another_account_gets_none() {
        let credential = |token: &str| Credential {
            issuer: "phala".to_owned(),
            token: token.to_owned().into(),
        };
        let add = |account: &str, payer: &str, token: &str| {
            keep_sign_in(account.to_owned(), payer.to_owned(), credential(token)).unwrap();
        };
        let token = |account| match sign_in_of(account) {
            SignIn::In(credential) => Some(credential.token.to_string()),
            _ => None,
        };
        let tokens = |credentials: Vec<Credential>| -> Vec<_> {
            let tokens = credentials.iter().map(|one| one.token.to_string());
            tokens.collect()
        };
        add("one", "plan", "first");
        add("one", "balance", "second");
        assert_eq!(token("one").as_deref(), Some("second"));
        assert_eq!(payers().unwrap(), ["balance", "plan"]);
        use_payer("plan".to_owned()).unwrap();
        assert_eq!(token("one").as_deref(), Some("first"));
        assert!(use_payer("other".to_owned()).is_err());

        // The one that pays stays. The other's key waits for the replies on their way.
        assert!(remove_payer("plan").is_err());
        remove_payer("balance").unwrap();
        assert_eq!(payers().unwrap(), ["plan"]);
        assert!(keys_to_end().is_empty());
        change(|kept| {
            kept.dropped[0].after = 0;
            Ok(())
        })
        .unwrap();
        assert_eq!(tokens(keys_to_end()), ["second"]);
        // It is told once that the provider could not do it, and tried again.
        assert!(key_ended(&credential("second"), false).unwrap());
        assert!(!key_ended(&credential("second"), false).unwrap());
        assert_eq!(tokens(keys_to_end()), ["second"]);
        assert!(!key_ended(&credential("second"), true).unwrap());
        assert!(keys_to_end().is_empty());
        // One that has not paid for long ends at once.
        add("one", "balance", "fourth");
        use_payer("plan".to_owned()).unwrap();
        change(|kept| {
            kept.held.iter_mut().for_each(|held| held.until = 0);
            Ok(())
        })
        .unwrap();
        remove_payer("balance").unwrap();
        assert_eq!(tokens(keys_to_end()), ["fourth"]);
        key_ended(&credential("fourth"), true).unwrap();

        // RedPill gives the same key again as long as it works. It is in use, and nothing ends it.
        add("one", "plan", "first");
        change(|kept| {
            kept.dropped.iter_mut().for_each(|one| one.after = 0);
            Ok(())
        })
        .unwrap();
        assert!(keys_to_end().is_empty());
        // Also when it was given up before, for the balance or for another person.
        add("one", "balance", "fifth");
        use_payer("plan".to_owned()).unwrap();
        remove_payer("balance").unwrap();
        add("one", "balance", "fifth");
        use_payer("plan".to_owned()).unwrap();
        change(|kept| {
            kept.held.iter_mut().for_each(|held| held.until = 0);
            kept.dropped.iter_mut().for_each(|one| one.after = 0);
            Ok(())
        })
        .unwrap();
        assert!(keys_to_end().is_empty());
        // Two ways to pay that have one key: it stays as long as one of them does.
        add("one", "studio", "fifth");
        use_payer("plan".to_owned()).unwrap();
        remove_payer("studio").unwrap();
        change(|kept| {
            kept.dropped.iter_mut().for_each(|one| one.after = 0);
            Ok(())
        })
        .unwrap();
        assert!(keys_to_end().is_empty());
        assert_eq!(payer_credential("balance").unwrap().token.as_str(), "fifth");
        // One that was made for nothing ends at once, but not one that is in use.
        give_up_key(credential("first")).unwrap();
        give_up_key(credential("sixth")).unwrap();
        assert_eq!(tokens(keys_to_end()), ["sixth"]);
        key_ended(&credential("sixth"), true).unwrap();
        remove_payer("balance").unwrap();
        key_ended(&credential("fifth"), true).unwrap();

        // The page of the first account is still there for a moment.
        add("two", "plan", "third");
        assert_eq!(token("one"), None);
        assert_eq!(token("two").as_deref(), Some("third"));
        assert_eq!(tokens(forget_sign_in().unwrap()), ["third", "first"]);
        assert_eq!(token("two"), None);

        // What could not be saved is not in use.
        add("one", "plan", "first");
        crate::keep_values_with(|| Err("The disk is full.".to_owned()));
        let before = token("one");
        let kept = keep_sign_in("one".to_owned(), "plan".to_owned(), credential("seventh"));
        assert!(kept.is_err());
        assert_eq!(token("one"), before);

        // The key store is locked: a key that comes now is told, and not ended before it is
        // known whether it is in use.
        hold(None);
        give_up_key(credential("eighth")).unwrap();
        assert!(holds_key(&credential("eighth")).is_err());
        assert_eq!(tokens(keys_to_end()), ["eighth"]);
        assert!(key_ended(&credential("eighth"), false).unwrap());
        assert!(!key_ended(&credential("eighth"), false).unwrap());
        assert!(!key_ended(&credential("eighth"), true).unwrap());
        assert!(keys_to_end().is_empty());
    }
}
