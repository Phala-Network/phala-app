//! The sign-in of the chat: keys of its own, one for each way to pay. They are
//! sealed like the chat's other secrets, and never go to TypeScript. Everything here may wait for the
//! system's key store.

use std::{
    sync::{Mutex, MutexGuard, PoisonError},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use account_login::short::{enabled, lasts, pause_after, Failure, Issuer, Pair};
use chat_channel::Credential;
use serde::{Deserialize, Serialize};

use crate::{sealed_values::Opened, values::values};

/// Its place among the sealed values. TypeScript cannot ask for this one.
pub(crate) const PLACE: &str = "chat sign-in";
const CREDENTIAL: &str = "credential";
/// The place of a sign-in that waits for the user. TypeScript cannot ask for this one either.
pub(crate) const WAITING: &str = "chat sign-in under way";

/// The sign-in of this app now.
pub(crate) enum SignIn {
    In(Credential),
    Renewable(Credential),
    Out,
    /// The system's key store does not give it now. Trying again may help.
    Locked,
    Disabled,
    Network,
    Later,
}

/// A key, and what it pays with, as the app names that.
#[derive(Clone, Serialize, Deserialize)]
struct Held {
    payer: String,
    credential: Credential,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session: Option<Session>,
    /// When no reply can be using it any more, in seconds, once it does not pay.
    #[serde(default)]
    until: u64,
}

#[derive(Clone, Serialize, Deserialize)]
struct Session {
    pair: Pair,
    old: Option<String>,
    retry: Option<(u64, u64, bool)>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    network: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    rejected: bool,
}

impl Held {
    fn revoke(self) -> Credential {
        let mut credential = self.credential;
        if let Some(session) = self.session {
            credential.token = session.pair.refresh.into();
        }
        credential
    }
}

/// A key that is not used any more.
#[derive(Clone, Serialize, Deserialize)]
pub struct GivenUp {
    pub credential: Credential,
    /// Never pass a refresh token to the background service, even when new issuance is off.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) direct: bool,
    /// The account's name, where it is known. Only to be shown, never for a log.
    #[serde(default)]
    pub name: Option<String>,
}

impl GivenUp {
    pub(crate) fn retry(&self) -> bool {
        self.direct || enabled(&self.credential.issuer)
    }
}

/// Kept until its provider has deleted it.
#[derive(Clone, Serialize, Deserialize)]
struct Dropped {
    #[serde(flatten)]
    key: GivenUp,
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
    /// As the user sees it. Sign-ins of older versions have none.
    #[serde(default)]
    name: Option<String>,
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
        held.any(|held| {
            *held.credential.token == *key.token
                || held
                    .session
                    .as_ref()
                    .is_some_and(|session| session.pair.refresh == *key.token)
        })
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
        self.dropped.extend(
            left.into_iter()
                .filter(|held: &Held| !held.credential.token.is_empty())
                .map(|held| Dropped {
                    after: held.until,
                    key: GivenUp {
                        direct: held.session.is_some(),
                        credential: held.revoke(),
                        name: self.name.clone(),
                    },
                    told: false,
                }),
        );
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

pub(crate) fn can_store() -> bool {
    values()
        .ok()
        .flatten()
        .is_some_and(|values| matches!(values.open(PLACE), Ok(Opened::Ready { .. })))
}

fn sign_in() -> Result<Kept, SignIn> {
    recall(stored)
}

/// Holds the lock while it reads, so that what it puts in memory is never older than a change.
fn recall(read: impl FnOnce() -> Result<Kept, SignIn>) -> Result<Kept, SignIn> {
    let mut held = HELD.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(kept) = &*held {
        return Ok(kept.clone());
    }
    let kept = read()?;
    *held = Some(kept.clone());
    Ok(kept)
}

fn stored() -> Result<Kept, SignIn> {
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
    kept.and_then(|(_, kept)| serde_json::from_str(&kept).ok())
        .ok_or(SignIn::Out)
}

/// Without a key store it stays until the app ends.
fn keep(mut next: Kept) -> Result<(), String> {
    // A provider can give a key again. In use it is not given up any more.
    let dropped = std::mem::take(&mut next.dropped).into_iter();
    next.dropped = dropped
        .filter(|one| !next.holds(&one.key.credential))
        .collect();
    if next.held.is_empty() && next.dropped.is_empty() {
        clear(PLACE)?;
        hold(None);
        return Ok(());
    }
    if next.held.iter().any(|held| held.session.is_some()) {
        if !save(&next)? {
            return Err("The device cannot store the new sign-in.".into());
        }
        // The copy in memory cannot prove that a replacement on disk can be opened.
        let saved = stored().map_err(|_| "The new sign-in cannot be read.")?;
        if serde_json::to_vec(&saved).map_err(|_| "Invalid sign-in.")?
            != serde_json::to_vec(&next).map_err(|_| "Invalid sign-in.")?
        {
            return Err("The new sign-in could not be confirmed.".into());
        }
    } else {
        save(&next)?;
    }
    hold(Some(next));
    Ok(())
}

/// Tells whether it is on the disk now.
fn save(kept: &Kept) -> Result<bool, String> {
    let kept = serde_json::to_string(kept).map_err(|error| error.to_string())?;
    write(PLACE, &kept)
}

fn write(place: &str, text: &str) -> Result<bool, String> {
    let Some(values) = values()? else {
        return Ok(false);
    };
    let failed = |error| format!("The sign-in could not be saved: {error}");
    let mut opened = values.open(place).map_err(failed)?;
    if opened == Opened::KeyMissing {
        values.clear(place).map_err(failed)?;
        opened = values.open(place).map_err(failed)?;
    }
    let ready = matches!(opened, Opened::Ready { .. });
    if ready {
        values.set(place, CREDENTIAL, text).map_err(failed)?;
    }
    Ok(ready)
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
/// account keeps the keys of its other ways to pay. `name` is what the user knows the account by.
pub fn keep_sign_in(
    account: String,
    name: Option<String>,
    payer: String,
    credential: Credential,
) -> Result<(), String> {
    keep_login(account, name, payer, credential, None)
}

pub(crate) fn keep_login(
    account: String,
    name: Option<String>,
    payer: String,
    credential: Credential,
    pair: Option<Pair>,
) -> Result<(), String> {
    let _one = CHANGE.lock().unwrap_or_else(PoisonError::into_inner);
    let mut kept = sign_in_or_none()?;
    let same = kept.account == account;
    #[cfg(feature = "folder-read")]
    if !same && !kept.account.is_empty() {
        crate::folder::clear_account(&kept.account)
            .map_err(|_| "Could not forget the previous account's folders.")?;
    }
    kept.retain(|held| same && held.payer != payer);
    kept.account = account;
    kept.name = name;
    kept.paying.clone_from(&payer);
    kept.held.push(Held {
        payer,
        credential,
        session: pair.map(|pair| Session {
            pair,
            old: None,
            retry: None,
            network: false,
            rejected: false,
        }),
        until: 0,
    });
    keep(kept)
}

/// Gives up a key that was made and is not taken into use, unless it was here before.
pub fn give_up_key(key: GivenUp) -> Result<(), String> {
    let _one = CHANGE.lock().unwrap_or_else(PoisonError::into_inner);
    let Ok(mut kept) = sign_in_or_none() else {
        unread().push(Dropped {
            key,
            after: 0,
            told: false,
        });
        return Ok(());
    };
    let mut dropped = kept.dropped.iter();
    let token = &key.credential.token;
    if kept.holds(&key.credential) || dropped.any(|one| *one.key.credential.token == **token) {
        return Ok(());
    }
    kept.dropped.push(Dropped {
        key,
        after: 0,
        told: false,
    });
    let saved = save(&kept);
    // To be ended it does not need to be saved.
    hold(Some(kept));
    saved.map(drop)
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
pub fn keys_to_end() -> Vec<GivenUp> {
    let mut dropped = sign_in().map_or_else(|_| Vec::new(), |kept| kept.dropped);
    dropped.extend(unread().iter().cloned());
    let due = dropped.into_iter().filter(|one| one.after <= now());
    due.map(|one| one.key).collect()
}

/// Forgets a given-up key that its provider has deleted. Of another one it tells
/// whether the user does not know yet that it is left. A session stays until revoked.
pub fn key_ended(key: &Credential, ended: bool) -> Result<bool, String> {
    let this = |one: &Dropped| *one.key.credential.token == *key.token;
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
            if kept.held.is_empty() {
                kept.dropped.retain(|one| one.key.retry() || !this(one));
            }
            Ok(())
        })?;
    }
    Ok(news)
}

/// Signs out on this device, and tells every key there was. They stay given up until
/// `forget_keys`, so that the next start ends them if the app ends before.
pub fn forget_sign_in() -> Result<Vec<GivenUp>, String> {
    let _one = CHANGE.lock().unwrap_or_else(PoisonError::into_inner);
    let mut next = Kept::default();
    if let Ok(mut kept) = sign_in() {
        kept.retain(|_| false);
        next.dropped = kept.dropped;
        for one in &mut next.dropped {
            one.after = 0;
            one.told = false;
        }
    }
    let left = next.dropped.iter().map(|one| one.key.clone()).collect();
    let noted = !next.dropped.is_empty() && save(&next) == Ok(true);
    // The sign-in from before must not stay on the disk, as when the key store is locked.
    let cleared = if noted { Ok(()) } else { clear(PLACE) };
    hold((!next.dropped.is_empty()).then_some(next));
    cleared.map(|()| left)
}

/// Forgets given-up keys, whether their providers have deleted them or not.
pub fn forget_keys(keys: &[GivenUp]) -> Result<(), String> {
    let _one = CHANGE.lock().unwrap_or_else(PoisonError::into_inner);
    let Ok(mut kept) = sign_in() else {
        return Ok(());
    };
    kept.dropped.retain(|one| {
        let mut keys = keys.iter();
        !keys.any(|key| *key.credential.token == *one.key.credential.token)
    });
    keep(kept)
}

/// Keeps a sign-in that waits for the user, as the app's host wrote it down, in place of any
/// other. Without a key store none is kept.
pub fn keep_waiting(waiting: &str) -> Result<(), String> {
    write(WAITING, waiting).map(drop)
}

pub fn waiting() -> Result<Option<String>, String> {
    let Some(values) = values()? else {
        return Ok(None);
    };
    match values.open(WAITING) {
        Ok(Opened::Ready { items, .. }) => Ok(items.into_iter().next().map(|(_, text)| text)),
        Ok(Opened::StoreUnavailable | Opened::KeyMissing) => Ok(None),
        _ => Err("The sign-in under way cannot be read now.".to_owned()),
    }
}

pub fn forget_waiting() -> Result<(), String> {
    clear(WAITING)
}

fn clear(place: &str) -> Result<(), String> {
    let Some(values) = values()? else {
        return Ok(());
    };
    let failed = |error| format!("The sign-in could not be deleted: {error}");
    values.clear(place).map_err(failed)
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

/// A legacy request does not wait for a provider ending an unrelated key.
/// For rotation, read again under the same lock as login and revocation.
pub(crate) async fn access(
    account: Option<String>,
    payer: Option<String>,
    rejected: Option<Credential>,
) -> SignIn {
    let read = move || {
        let kept = sign_in()?;
        if account.as_ref().is_some_and(|id| *id != kept.account) {
            return Err(SignIn::Out);
        }
        let id = payer.as_ref().unwrap_or(&kept.paying);
        let held = kept
            .held
            .into_iter()
            .find(|one| one.payer == *id)
            .ok_or(SignIn::Out)?;
        if held.credential.token.is_empty() {
            return Err(SignIn::Out);
        }
        if held.session.is_none() && !enabled(&held.credential.issuer) {
            return Err(SignIn::In(held.credential));
        }
        Ok(held)
    };
    if let Err(outcome) = tokio::task::spawn_blocking(read.clone())
        .await
        .unwrap_or(Err(SignIn::Locked))
    {
        return outcome;
    }
    let _owner = super::account::KEYS.write().await;
    let held = match tokio::task::spawn_blocking(read)
        .await
        .unwrap_or(Err(SignIn::Locked))
    {
        Ok(one) => one,
        Err(outcome) => return outcome,
    };
    let Some(api) = Issuer::of(&held.credential.issuer) else {
        return SignIn::Later;
    };
    let force = held.session.is_some()
        && rejected.is_some_and(|used| *used.token == *held.credential.token);
    match rotate(held, &api, force).await {
        Ok(credential) => SignIn::Renewable(credential),
        Err(error) => error,
    }
}

/// Whether it is stored now. Without that, live access goes on: the issuer takes the stored
/// refresh token until a newer one is used, and only a stored one is ever used.
/// It fails if the payer was removed meanwhile.
async fn store(one: &Held) -> Result<bool, SignIn> {
    let next = one.clone();
    tokio::task::spawn_blocking(move || {
        let mut found = false;
        let changed = change(|kept| {
            let before = kept
                .of(&next.payer)
                .ok_or("The payer was removed.")?
                .clone();
            // Two payer entries can share a key. Rotate them in the same write.
            for held in kept
                .held
                .iter_mut()
                .filter(|held| held.credential.token == before.token)
            {
                held.credential = next.credential.clone();
                held.session = next.session.clone();
            }
            found = true;
            Ok(())
        });
        found.then_some(changed.is_ok()).ok_or(SignIn::Later)
    })
    .await
    .unwrap_or(Err(SignIn::Later))
}

fn during_pause(one: &Held, session: &Session, disabled: bool) -> Result<Credential, SignIn> {
    if disabled {
        return Err(SignIn::Disabled);
    }
    if !session.rejected && session.pair.live() {
        return Ok(one.credential.clone());
    }
    Err(if session.network {
        SignIn::Network
    } else {
        SignIn::Later
    })
}

async fn rotate(mut one: Held, api: &Issuer<'_>, force: bool) -> Result<Credential, SignIn> {
    if one.session.is_none() {
        if !super::account::can_store().await {
            return Ok(one.credential);
        }
        let Ok(pair) = api.exchange(&one.credential.token).await else {
            // Exchange never proves possession. The old key is still valid.
            return Ok(one.credential);
        };
        let original = one.credential.clone();
        let old = Some(one.credential.token.to_string());
        one.credential.token = pair.access.clone().into();
        one.session = Some(Session {
            pair,
            old,
            retry: None,
            network: false,
            rejected: false,
        });
        if !store(&one).await? {
            // No proof was sent, so the original key still works.
            return Ok(original);
        }
    }
    let mut session = one.session.clone().ok_or(SignIn::Later)?;
    if let Some((until, delay, disabled)) = session.retry {
        if lasts((until, delay)) {
            if force && !session.rejected {
                session.rejected = true;
                one.session = Some(session.clone());
                store(&one).await?;
            }
            return during_pause(&one, &session, disabled);
        }
    }
    session.rejected |= force;
    let swapping = session.old.is_some();
    if !swapping && !force && session.retry.is_none() && session.pair.ready() {
        return Ok(one.credential);
    }
    let mut result = if swapping {
        api.prove(&session.pair).await
    } else {
        api.renew(&session.pair.refresh).await
    };
    if swapping && matches!(result, Err(Failure::Stale)) {
        session.rejected = true;
        // RedPill may have activated before this computer went to sleep.
        result = match api.renew(&session.pair.refresh).await {
            Ok(pair) => {
                one.credential.token = pair.access.clone().into();
                session.pair = pair;
                session.rejected = false;
                one.session = Some(session.clone());
                if !store(&one).await? {
                    return Ok(one.credential);
                }
                api.prove(&session.pair).await
            }
            Err(error) => Err(error),
        };
    }
    match result {
        Ok(pair) => {
            one.credential.token = pair.access.clone().into();
            let ready = pair.live();
            session.pair = pair;
            session.retry = None;
            session.network = false;
            session.rejected = false;
            one.session = Some(session.clone());
            if store(&one).await? && swapping {
                session.old = None;
                one.session = Some(session);
                store(&one).await?;
            }
            if !ready {
                return Err(SignIn::Later);
            }
            Ok(one.credential)
        }
        Err(Failure::Ended) => {
            one.session = None;
            // A second RedPill exchange invalidates the first unactivated pair.
            if let (Issuer::RedPill(_), Some(old)) = (api, session.old) {
                one.credential.token = old.into();
                store(&one).await?;
                return Ok(one.credential);
            }
            one.credential.token.clear();
            store(&one).await?;
            Err(SignIn::Out)
        }
        Err(error) => {
            let disabled = error == Failure::Disabled;
            session.rejected |= disabled;
            let before = session.retry.map(|(until, delay, _)| (until, delay));
            let (until, delay) = pause_after(&error, before);
            session.retry = Some((until, delay, disabled));
            session.network = error == Failure::Network;
            let fallback = during_pause(&one, &session, disabled);
            one.session = Some(session);
            store(&one).await?;
            fallback
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One for all: the sign-in is the app's.
    #[tokio::test]
    async fn each_way_to_pay_has_its_key_and_another_account_gets_none() {
        let credential = |token: &str| Credential {
            issuer: "phala".to_owned(),
            token: token.to_owned().into(),
        };
        let add = |account: &str, payer: &str, token: &str| {
            let name = Some(format!("Name of {account}"));
            keep_sign_in(
                account.to_owned(),
                name,
                payer.to_owned(),
                credential(token),
            )
            .unwrap();
        };
        let made = |token: &str| GivenUp {
            direct: false,
            credential: credential(token),
            name: None,
        };
        let token = async |account: &str| match access(Some(account.to_owned()), None, None).await {
            SignIn::In(credential) => Some(credential.token.to_string()),
            _ => None,
        };
        let tokens = |keys: Vec<GivenUp>| -> Vec<_> {
            let tokens = keys.iter().map(|one| one.credential.token.to_string());
            tokens.collect()
        };
        add("one", "plan", "first");
        add("one", "balance", "second");
        assert_eq!(token("one").await.as_deref(), Some("second"));
        assert_eq!(payers().unwrap(), ["balance", "plan"]);
        use_payer("plan".to_owned()).unwrap();
        assert_eq!(token("one").await.as_deref(), Some("first"));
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
        assert_eq!(
            super::super::account::payer_access("balance".to_owned())
                .await
                .unwrap()
                .unwrap()
                .0
                .token
                .as_str(),
            "fifth"
        );
        // One that was made for nothing ends at once, but not one that is in use.
        give_up_key(made("first")).unwrap();
        give_up_key(made("sixth")).unwrap();
        assert_eq!(tokens(keys_to_end()), ["sixth"]);
        key_ended(&credential("sixth"), true).unwrap();
        remove_payer("balance").unwrap();
        key_ended(&credential("fifth"), true).unwrap();

        // The page of the first account is still there for a moment.
        add("two", "plan", "third");
        assert_eq!(token("one").await, None);
        assert_eq!(token("two").await.as_deref(), Some("third"));
        let left = forget_sign_in().unwrap();
        let mut named: Vec<_> = left
            .iter()
            .map(|one| (one.credential.token.to_string(), one.name.clone().unwrap()))
            .collect();
        named.sort();
        let name = |token: &str, name: &str| (token.to_owned(), name.to_owned());
        assert_eq!(
            named,
            [name("first", "Name of one"), name("third", "Name of two")]
        );
        assert_eq!(token("two").await, None);
        assert!(payers().unwrap().is_empty());
        // The app may end before the providers have answered: the next start still has them, by name.
        assert_eq!(keys_to_end().len(), 2);
        assert!(keys_to_end().iter().all(|one| one.name.is_some()));
        forget_keys(&left).unwrap();
        assert!(keys_to_end().is_empty());

        // A reader that began before a sign-out and is slow brings nobody back.
        add("one", "plan", "first");
        let before = sign_in().ok().unwrap();
        hold(None);
        let (began, reading) = std::sync::mpsc::channel();
        let reader = std::thread::spawn(move || {
            recall(|| {
                began.send(()).unwrap();
                std::thread::sleep(Duration::from_millis(200));
                Ok(before)
            })
            .is_ok()
        });
        reading.recv().unwrap();
        let left = forget_sign_in().unwrap();
        assert!(reader.join().unwrap());
        assert!(payers().unwrap().is_empty());
        forget_keys(&left).unwrap();

        // What could not be saved is not in use.
        add("one", "plan", "first");
        crate::keep_values_with(|| Err("The disk is full.".to_owned()));
        let before = token("one").await;
        let kept = keep_sign_in(
            "one".to_owned(),
            None,
            "plan".to_owned(),
            credential("seventh"),
        );
        assert!(kept.is_err());
        assert_eq!(token("one").await, before);

        // The key store is locked: a key that comes now is told, and not ended before it is
        // known whether it is in use.
        hold(None);
        give_up_key(made("eighth")).unwrap();
        assert!(holds_key(&credential("eighth")).is_err());
        assert_eq!(tokens(keys_to_end()), ["eighth"]);
        assert!(key_ended(&credential("eighth"), false).unwrap());
        assert!(!key_ended(&credential("eighth"), false).unwrap());
        assert!(!key_ended(&credential("eighth"), true).unwrap());
        assert!(keys_to_end().is_empty());
    }

    #[test]
    fn a_sign_in_of_an_older_version_is_read_and_has_no_name() {
        let key = r#"{"issuer":"phala","token":"one"}"#;
        let kept: Kept = serde_json::from_str(&format!(
            r#"{{"account":"a","held":[{{"payer":"p","credential":{key}}}],"paying":"p","dropped":[{{"credential":{key},"after":7,"told":true}}]}}"#
        ))
        .unwrap();
        assert!(kept.name.is_none() && kept.dropped[0].key.name.is_none());
        assert_eq!(kept.dropped[0].key.credential.token.as_str(), "one");
        assert!(kept.dropped[0].told);
    }
}
