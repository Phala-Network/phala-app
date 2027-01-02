//! The sign-in to Phala and RedPill, for `src/phone/sign-in.ts`. The keys stay in `chat-host`.

use std::future::Future;

use account_login::{phala_at, Error, PendingLogin, Reason, Waiting};
use account_types::{AccountFunding, ConfidentialProfileInput, LoginPresentation, ServiceProvider};
use chat_host::{
    account::{self, Finished, KeyLeft, Login, Made},
    Credential,
};
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::key_store::folder;

/// The app's name at Phala, whose approval page and list of keys show it.
const PHALA_NAME: &str = "phala-app";

/// The one in progress. The phone may end the app while the user is in the browser, so it is
/// also kept sealed, as [`Kept`], until it ends.
static PENDING: Mutex<Option<PendingLogin>> = Mutex::const_new(None);

#[derive(Serialize, Deserialize)]
struct Kept {
    waiting: Waiting,
    /// What the page wants to know when it goes on.
    note: Value,
}

/// A sign-in from before the app ended.
#[derive(Serialize)]
struct Resumed {
    #[serde(flatten)]
    presentation: LoginPresentation,
    provider: ServiceProvider,
    note: Value,
}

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
    /// Asks the provider for a code and the address of the page that takes it. `note` is JSON
    /// that `resume` gives back.
    pub async fn begin(profile: String, note: String) -> Result<String, JsError> {
        json(async move { begin(read(&profile)?, read(&note)?).await }).await
    }

    /// The sign-in that still waited for the user when the app ended, or null. It goes on.
    pub async fn resume() -> Result<String, JsError> {
        json(resume()).await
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
                    pair: None,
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
            let finished = account::finish_login(login, making).await;
            forget().await;
            match finished? {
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
                if pending.is_some() {
                    forget().await;
                }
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
            let Some((key, _)) = account::payer_access(payer).await? else {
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
        json(sign_out()).await
    }
}

async fn begin(profile: ConfidentialProfileInput, note: Value) -> Result<LoginPresentation, Error> {
    let before = PENDING.lock().await.take();
    if let Some(before) = before {
        let id = before.presentation.id.clone();
        if let Err(error) = account::cancel_login(id, unused(Some(before))).await {
            tracing::warn!("The sign-in before could not be cancelled: {error}");
        }
    }
    // It must not come back, also when this one fails.
    forget().await;
    let waiting = Waiting::ask(profile, PHALA_NAME).await?;
    let presentation = waiting.presentation.clone();
    let mut pending = PENDING.lock().await;
    let kept = Kept { waiting, note };
    let text = serde_json::to_string(&kept).map_err(|_| "A sign-in without JSON.")?;
    if let Err(error) = account::keep_waiting(text).await {
        // It works as long as the app does.
        tracing::warn!("The sign-in under way is not kept: {error}");
    }
    *pending = Some(kept.waiting.follow(PHALA_NAME, false)?);
    Ok(presentation)
}

async fn resume() -> Result<Option<Resumed>, Error> {
    let mut pending = PENDING.lock().await;
    let Some(kept) = account::waiting().await? else {
        return Ok(None);
    };
    let Ok(Kept { waiting, note }) = serde_json::from_str(&kept) else {
        forget().await;
        return Ok(None);
    };
    let resumed = Resumed {
        presentation: waiting.presentation.clone(),
        provider: waiting.profile.provider,
        note,
    };
    // Only the page was gone.
    let goes_on = |one: &PendingLogin| one.presentation.id == resumed.presentation.id;
    if !pending.as_ref().is_some_and(goes_on) {
        let Ok(next) = waiting.follow(PHALA_NAME, true) else {
            forget().await;
            return Ok(None);
        };
        *pending = Some(next);
    }
    Ok(Some(resumed))
}

async fn sign_out() -> Result<Vec<KeyLeft>, Error> {
    forget().await;
    Ok(account::sign_out(end_key).await?)
}

/// Deletes the kept sign-in.
async fn forget() {
    if let Err(error) = account::forget_waiting().await {
        tracing::warn!("{error}");
    }
}

/// The key that was made for a cancelled sign-in, if any.
async fn unused(pending: Option<PendingLogin>) -> Result<Option<(Credential, bool)>, Error> {
    let Some(pending) = pending else {
        return Ok(None);
    };
    let key = pending.unused_key().await?;
    key.map(|(provider, key)| credential(provider, key).map(|key| (key, false)))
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

#[cfg(all(test, feature = "mock-service"))]
mod tests {
    use std::sync::{Arc, LazyLock};

    use axum::{http::StatusCode, routing::post, Json, Router};
    use chat_host::SealedValues;
    use keyring_core::{mock, CredentialStore};
    use serde_json::json;

    use super::*;

    static FOLDER: LazyLock<tempfile::TempDir> = LazyLock::new(|| tempfile::tempdir().unwrap());
    static STORE: LazyLock<Arc<CredentialStore>> = LazyLock::new(|| mock::Store::new().unwrap());

    /// Phala, where every code has been used: that answer is lost.
    async fn phala() -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let code = json!({
            "device_code": "secret", "user_code": "CODE", "verification_uri": format!("{base}/device"),
            "expires_in": 60, "interval": 1,
        });
        let used = json!({ "detail": { "error": "expired_token" } });
        let router = Router::new()
            .route("/api/v1/auth/device/code", post(async || Json(code)))
            .route(
                "/api/v1/auth/device/token",
                post(async || (StatusCode::BAD_REQUEST, Json(used))),
            );
        tokio::spawn(async move { axum::serve(listener, router).await });
        base
    }

    /// The app ends, and starts again.
    async fn restart() -> Option<Resumed> {
        *PENDING.lock().await = None;
        resume().await.unwrap()
    }

    #[tokio::test]
    async fn only_the_last_sign_in_goes_on_after_the_app_ended_and_none_after_signing_out() {
        account_login::test_support::PHALA
            .set(phala().await)
            .unwrap();
        chat_host::keep_values_with(|| {
            Ok(SealedValues::new(FOLDER.path().join("chats"), || {
                Some(STORE.clone())
            }))
        });
        let profile = || ConfidentialProfileInput {
            id: "chat".into(),
            name: "Phala".into(),
            provider: ServiceProvider::Phala,
            remote_url: String::new(),
        };
        assert!(restart().await.is_none());
        begin(profile(), json!(null)).await.unwrap();
        let last = begin(profile(), json!({ "funding": "credits" }))
            .await
            .unwrap();
        let resumed = restart().await.unwrap();
        assert_eq!(resumed.presentation.id, last.id);
        assert_eq!(resumed.note, json!({ "funding": "credits" }));

        // The key may have come to the app that ended.
        let error = loop {
            let mut pending = PENDING.lock().await;
            match pending.as_mut().unwrap().poll(&last.id).await {
                Ok(_) => drop(pending),
                Err(error) => break error,
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        };
        assert_eq!(error, Error::Account(Reason::AnswerLost));

        sign_out().await.unwrap();
        assert!(restart().await.is_none());
    }
}
