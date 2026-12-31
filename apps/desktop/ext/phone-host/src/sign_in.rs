//! The sign-in to Phala and RedPill, for `src/phone/sign-in.ts`. The keys stay in `chat-host`.

use std::future::Future;

use account_login::{phala_at, Error, PendingLogin, Reason};
use account_types::{AccountFunding, ConfidentialProfileInput, ServiceProvider};
use chat_host::{
    account::{self, Finished, Login, Made},
    Credential,
};
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::key_store::folder;

/// The app's name at Phala, whose approval page and list of keys show it.
const PHALA_NAME: &str = "phala-app";

/// The one in progress.
static PENDING: Mutex<Option<PendingLogin>> = Mutex::const_new(None);

/// What the page says about a sign-in that the user approved.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Approved {
    id: String,
    account: String,
    name: Option<String>,
    payer: String,
    profile: ConfidentialProfileInput,
    workspace_id: Option<i64>,
    funding: Option<AccountFunding>,
}

/// Objects go in and out as JSON, in the shapes of `src/shared/contracts.ts`.
#[module]
pub struct PhoneSignIn;

#[module]
impl PhoneSignIn {
    /// Asks the provider for a code and the address of the page that takes it.
    pub async fn begin(profile: String) -> Result<String, JsError> {
        json(async move {
            let profile = read(&profile)?;
            let before = PENDING.lock().await.take();
            if let Some(before) = before {
                let id = before.presentation.id.clone();
                if let Err(error) = account::cancel_login(id, unused(Some(before))).await {
                    tracing::warn!("The sign-in before could not be cancelled: {error}");
                }
            }
            let pending = account_login::begin(profile, PHALA_NAME).await?;
            let presentation = pending.presentation.clone();
            *PENDING.lock().await = Some(pending);
            Ok(presentation)
        })
        .await
    }

    /// Who approved it and with what, or null until then.
    pub async fn poll(id: String) -> Result<String, JsError> {
        json(async move {
            let mut pending = PENDING.lock().await;
            let pending = pending
                .as_mut()
                .ok_or(Error::Refused(Reason::SignInEnded))?;
            pending.poll(&id).await
        })
        .await
    }

    /// What is left for the user of an approved sign-in.
    pub async fn balance_of_login(id: String) -> Result<String, JsError> {
        json(async move {
            let (provider, secret) = {
                let mut pending = PENDING.lock().await;
                let pending = pending
                    .as_mut()
                    .ok_or(Error::Refused(Reason::SignInEnded))?;
                pending.balance_credential(&id).await?
            };
            account_login::account_balance(&provider, &secret).await
        })
        .await
    }

    /// Takes its key into use. False when it was cancelled first.
    pub async fn finish(approved: String) -> Result<bool, JsError> {
        run(async move {
            let Approved {
                id,
                account,
                name,
                payer,
                profile,
                workspace_id,
                funding,
            } = read(&approved)?;
            let making = async {
                let mut pending = PENDING.lock().await;
                let made = account_login::finish(
                    &mut pending,
                    &id,
                    &profile,
                    installation_id,
                    workspace_id,
                    funding,
                );
                let made = made.await?;
                Ok::<_, Error>(Made {
                    credential: credential(profile.provider, made.key)?,
                    account_id: made.account_id,
                    active: made.active,
                })
            };
            let login = Login {
                id: id.clone(),
                account,
                name,
                payer,
            };
            match account::finish_login(login, making).await? {
                Finished::InUse => Ok(true),
                Finished::Cancelled => Ok(false),
                Finished::Ended => Err(Error::Refused(Reason::SignInEnded)),
            }
        })
        .await
    }

    /// Until its key is in use. One that was made ends with `end_keys`.
    pub async fn cancel(id: String) -> Result<(), JsError> {
        run(async move {
            account::cancel_login(id.clone(), async {
                let is_it = |pending: &mut PendingLogin| pending.presentation.id == id;
                let pending = PENDING.lock().await.take_if(is_it);
                unused(pending).await
            })
            .await
        })
        .await
    }

    /// Those that have a key, and first the one that pays.
    pub async fn payers() -> Result<Vec<String>, JsError> {
        run(async { Ok(account::payers().await?) }).await
    }

    /// It pays from the next message on.
    pub async fn use_payer(payer: String) -> Result<(), JsError> {
        run(async { Ok(account::use_payer(payer).await?) }).await
    }

    /// Not the one that pays.
    pub async fn remove_payer(payer: String) -> Result<(), JsError> {
        run(async { Ok(account::remove_payer(payer).await?) }).await
    }

    /// What is left for this payer, or null.
    pub async fn balance(payer: String) -> Result<String, JsError> {
        json(async move {
            let Some(key) = account::payer_credential(payer).await? else {
                return Ok(None);
            };
            account_login::account_balance(&provider(&key)?, &key.token).await
        })
        .await
    }

    /// Ends the given-up keys that no reply can be using, and tells which could not be.
    pub async fn end_keys() -> Result<String, JsError> {
        json(async { Ok(account::end_keys(end_key).await?) }).await
    }

    /// Tells which keys may still work.
    pub async fn sign_out() -> Result<String, JsError> {
        json(async { Ok(account::sign_out(end_key).await?) }).await
    }
}

/// The key that was made for a cancelled sign-in, if any.
async fn unused(pending: Option<PendingLogin>) -> Result<Option<Credential>, Error> {
    let Some(pending) = pending else {
        return Ok(None);
    };
    let key = pending.unused_key().await?;
    key.map(|(provider, key)| credential(provider, key))
        .transpose()
}

/// RedPill gives the same key again for the same ID, and ends the one before. Another phone
/// that gets this one's backup has to have its own.
fn installation_id() -> Result<Uuid, Error> {
    let not_kept = |_| Error::Account(Reason::InstallationNotKept);
    let file = folder("sign-in").map_err(not_kept)?.join("installation-id");
    let kept = private_fs::read_private_text(&file)
        .map_err(|_| Error::Account(Reason::InstallationUnread))?;
    if let Some(id) = kept {
        return Uuid::parse_str(id.trim()).map_err(|_| Error::Account(Reason::InstallationBroken));
    }
    let id = Uuid::new_v4();
    private_fs::write_private_atomic(&file, &id.to_string(), Some(None)).map_err(not_kept)?;
    Ok(id)
}

async fn end_key(key: Credential) -> bool {
    let Ok(provider) = provider(&key) else {
        return false;
    };
    let ended = account_login::end_key(provider, &key.token, phala_at().0).await;
    ended.is_ok()
}

fn credential(provider: ServiceProvider, key: String) -> Result<Credential, Error> {
    let issuer = provider.issuer().ok_or(NO_PROVIDER)?;
    Ok(Credential {
        issuer: issuer.to_owned(),
        token: key.into(),
    })
}

fn provider(key: &Credential) -> Result<ServiceProvider, Error> {
    Ok(ServiceProvider::of_issuer(&key.issuer).ok_or(NO_PROVIDER)?)
}

const NO_PROVIDER: &str = "The chat needs an account of Phala or RedPill.";

fn read<'a, T: Deserialize<'a>>(json: &'a str) -> Result<T, Error> {
    Ok(serde_json::from_str(json).map_err(|_| "This is no sign-in.")?)
}

/// NSH's threads have no Tokio, which the requests need.
async fn run<T: Send + 'static>(
    work: impl Future<Output = Result<T, Error>> + Send + 'static,
) -> Result<T, JsError> {
    let done = chat_channel::on_network(work).await;
    let done = done.unwrap_or_else(|_| Err("The sign-in stopped.".into()));
    done.map_err(|error| {
        let code = match error {
            Error::Account(Reason::AnswerLost) => "answerLost",
            _ => "failed",
        };
        JsError::Error(error.to_string()).with_code(code)
    })
}

async fn json<T: Serialize + Send + 'static>(
    work: impl Future<Output = Result<T, Error>> + Send + 'static,
) -> Result<String, JsError> {
    run(async {
        let answer = serde_json::to_string(&work.await?);
        Ok(answer.map_err(|_| "The sign-in's answer has no JSON.")?)
    })
    .await
}
