//! The steps of the chat's sign-in. The app's host asks the providers, and gives its requests here.

use std::{
    future::Future,
    sync::{Mutex, MutexGuard, PoisonError},
};

use serde::Serialize;
use tokio::{sync::RwLock, task::JoinSet};

use crate::{sign_in, Credential, GivenUp};

/// What the page says about a sign-in that the user finished in the browser.
pub struct Login {
    pub id: String,
    /// Whom the page takes the user for: `<issuer>-<account>`.
    pub account: String,
    pub name: Option<String>,
    pub payer: String,
}

/// The key of a finished sign-in.
pub struct Made {
    pub pair: Option<account_login::short::Pair>,
    pub credential: Credential,
    pub account_id: String,
    /// Whether the provider still takes it.
    pub active: bool,
}

#[derive(Debug, PartialEq)]
pub enum Finished {
    InUse,
    /// By the user, before the key was in use.
    Cancelled,
    /// The provider takes the new key no more.
    Ended,
}

/// Where a key may still work.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct KeyLeft {
    /// The issuer of the key.
    pub provider: String,
    /// The account's name, where it is known. Only for the page, never for a log.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
}

impl KeyLeft {
    fn of(key: &GivenUp) -> Self {
        Self {
            provider: key.credential.issuer.clone(),
            account: key.name.clone(),
        }
    }
}

/// A sign-in goes alone: a provider can give the key again that it is just asked to end.
pub(crate) static KEYS: RwLock<()> = RwLock::const_new(());
/// The sign-ins that the user cancelled. One can still get its key after the next began.
static CANCELLED: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn cancelled() -> MutexGuard<'static, Vec<String>> {
    CANCELLED.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The system's key store can keep its caller waiting.
async fn blocking<T: Send + 'static>(
    operation: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(operation)
        .await
        .map_err(|_| "The chat's sign-in could not be changed.")?
}

/// Takes the key that `making` gives into use. When the user cancelled the sign-in, or
/// something fails, nothing changes, and `end_keys` ends the new key.
pub async fn finish_login<E: From<String>>(
    login: Login,
    making: impl Future<Output = Result<Made, E>>,
) -> Result<Finished, E> {
    let _alone = KEYS.write().await;
    let made = making.await?;
    let used = blocking(move || {
        let Login {
            id,
            account,
            name,
            payer,
        } = login;
        let mut credential = made.credential;
        let used = if !made.active {
            Ok(Finished::Ended)
        } else if account != format!("{}-{}", credential.issuer, made.account_id) {
            Err("The sign-in is another person's.".to_owned())
        } else if cancelled().contains(&id) {
            Ok(Finished::Cancelled)
        } else {
            sign_in::keep_login(
                account,
                name.clone(),
                payer,
                credential.clone(),
                made.pair.clone(),
            )
            .map(|()| Finished::InUse)
        };
        if used != Ok(Finished::InUse) {
            if let Some(pair) = &made.pair {
                credential.token = pair.refresh.clone().into();
            }
            sign_in::give_up_key(GivenUp {
                direct: made.pair.is_some(),
                credential,
                name,
            })?;
        }
        used
    });
    Ok(used.await?)
}

/// Comes too late when the key is in use already. `cancelling` gives a key that was made
/// all the same.
pub async fn cancel_login<E: From<String>>(
    id: String,
    cancelling: impl Future<Output = Result<Option<Credential>, E>>,
) -> Result<(), E> {
    cancelled().push(id);
    if let Some(credential) = cancelling.await? {
        let key = GivenUp {
            direct: account_login::short::enabled(&credential.issuer),
            credential,
            name: None,
        };
        blocking(move || sign_in::give_up_key(key)).await?;
    }
    Ok(())
}

/// Keeps a sign-in that waits for the user, for the next start of the app.
pub async fn keep_waiting(waiting: String) -> Result<(), String> {
    blocking(move || sign_in::keep_waiting(&waiting)).await
}

pub async fn waiting() -> Result<Option<String>, String> {
    blocking(sign_in::waiting).await
}

pub async fn forget_waiting() -> Result<(), String> {
    blocking(sign_in::forget_waiting).await
}

/// The ways to pay that have a key here, and first the one that pays.
pub async fn payers() -> Result<Vec<String>, String> {
    blocking(sign_in::payers).await
}

pub async fn payer_credential(payer: String) -> Result<Option<Credential>, String> {
    Ok(payer_access(payer).await?.map(|(key, _)| key))
}

/// A renewable credential stays in the Chat host even if new issuance was switched off.
pub async fn payer_access(payer: String) -> Result<Option<(Credential, bool)>, String> {
    match sign_in::access(None, Some(payer), None).await {
        sign_in::SignIn::In(credential) => Ok(Some((credential, false))),
        sign_in::SignIn::Renewable(credential) => Ok(Some((credential, true))),
        sign_in::SignIn::Out => Ok(None),
        _ => Err("The sign-in cannot be renewed now.".into()),
    }
}

pub async fn use_payer(payer: String) -> Result<(), String> {
    blocking(move || sign_in::use_payer(payer)).await
}

pub async fn remove_payer(payer: String) -> Result<(), String> {
    let _owner = KEYS.write().await;
    blocking(move || sign_in::remove_payer(&payer)).await
}

/// Ends the given-up keys that no reply can be using. What fails is tried again
/// with the next start while somebody is signed in, and comes back the first time.
/// `end` says whether the provider ended the key.
pub async fn end_keys<F: Future<Output = bool>>(
    end: impl Fn(Credential) -> F,
) -> Result<Vec<KeyLeft>, String> {
    let mut left = Vec::new();
    for key in blocking(|| Ok(sign_in::keys_to_end())).await? {
        let _keys = KEYS.read().await;
        let place = KeyLeft::of(&key);
        let ended = end_key(&end, &key).await;
        if blocking(move || sign_in::key_ended(&key.credential, ended)).await?
            && !left.contains(&place)
        {
            left.push(place);
        }
    }
    Ok(left)
}

/// One that is in use again since it was given up stays.
async fn end_key<F: Future<Output = bool>>(end: &impl Fn(Credential) -> F, key: &GivenUp) -> bool {
    let credential = &key.credential;
    let one = credential.clone();
    match blocking(move || sign_in::holds_key(&one)).await {
        Ok(false) => {}
        held => return held.is_ok(),
    }
    let ended = if key.direct {
        let Some(api) = account_login::short::Issuer::of(&credential.issuer) else {
            return false;
        };
        api.revoke(&credential.token).await
    } else {
        end(credential.clone()).await
    };
    if !ended {
        tracing::warn!("A key of the chat could not be ended at its provider");
    }
    ended
}

/// The user is out in any case. Tells where a key may still work.
pub async fn sign_out<F: Future<Output = bool> + Send>(
    end: impl Fn(Credential) -> F + Clone + Send + Sync + 'static,
) -> Result<Vec<KeyLeft>, String> {
    let mut ending = JoinSet::new();
    let _keys = KEYS.read().await;
    let keys = blocking(sign_in::forget_sign_in).await?;
    for key in keys {
        let end = end.clone();
        ending.spawn(async move {
            let ended = end_key(&end, &key).await;
            (key, ended)
        });
    }
    let mut left = Vec::new();
    let mut done = Vec::new();
    for (key, ended) in ending.join_all().await {
        if !ended {
            left.push(KeyLeft::of(&key));
        }
        if ended || !key.retry() {
            done.push(key);
        }
    }
    left.sort();
    left.dedup();
    // Not before the providers have answered: the app may end until then.
    blocking(move || sign_in::forget_keys(&done)).await?;
    Ok(left)
}
