use std::{collections::HashMap, sync::Arc};

use chat_channel::{on_network, Channel, ChannelError, GatewayRelease, Reply, Request, Verifier};
use nsh_core::prelude::*;
use serde_json::{json, Value};
use tokio::sync::Mutex;
use tokio_util::sync::{CancellationToken, DropGuard};

use crate::{
    failure,
    sign_in::{access, SignIn},
};

/// Accepts these releases alone, each a `measurements.json`.
fn verifier(releases: &[String]) -> Result<Verifier, JsError> {
    let releases = releases
        .iter()
        .map(|release| GatewayRelease::parse(release.as_bytes()))
        .collect::<Result<_, _>>()
        .map_err(|error| failure("attestation", error))?;
    let verifier = Verifier::new(releases);
    #[cfg(feature = "test-root")]
    let verifier = with_test_root(verifier);
    Ok(verifier)
}

#[cfg(feature = "test-root")]
fn with_test_root(verifier: Verifier) -> Verifier {
    use base64::{engine::general_purpose::STANDARD, Engine as _};

    let file = std::env::var("CHAT_TEST_ROOT").expect("CHAT_TEST_ROOT");
    let hardware = std::fs::read(file).expect("the test's hardware");
    let hardware: Value = serde_json::from_slice(&hardware).expect("JSON");
    let of = |name: &str| hardware[name].as_str().expect("text").to_owned();
    verifier.with_test_root(of("pccs"), STANDARD.decode(of("root")).expect("base64"))
}

/// The sealed channel of one account to one instance of the chat service.
#[class]
pub struct ChatChannel {
    account: String,
    channel: Arc<Channel>,
}

#[class]
impl ChatChannel {
    /// Nothing is sent yet. `releases` are the accepted ones, each a `measurements.json`.
    /// `account` is the one that `keep_sign_in` got.
    pub fn new(origin: String, account: String, releases: Vec<String>) -> Result<Self, JsError> {
        let channel = Channel::new(&origin, verifier(&releases)?).map_err(js_error)?;
        Ok(Self {
            account,
            channel: Arc::new(channel),
        })
    }

    /// Verifies the service's hardware and release; fails when it cannot.
    pub async fn confirm(this: Instance<Self>) -> Result<(), JsError> {
        let channel = this.with(|this| this.channel.clone());
        let confirmed = on_network(async move { channel.confirm().await }).await;
        confirmed.and_then(|done| done).map_err(js_error)
    }

    /// What was found out last, as JSON, also when the service was refused.
    pub fn proof(&self) -> Option<String> {
        let proof = self.channel.proof()?;
        let report: Value = serde_json::from_slice(&proof.report).unwrap_or(Value::Null);
        let proof = json!({
            "at": proof.at * 1000,
            "checks": proof.checks,
            "evidence": { "nonce": proof.nonce, "report": report },
        });
        Some(proof.to_string())
    }

    /// A request. `respond` sends it once the service is verified, with the
    /// account's sign-in inside the seal, and not with another's.
    pub fn request(
        &self,
        method: String,
        path: String,
        headers: HashMap<String, String>,
        body: Option<Vec<u8>>,
    ) -> ChatRequest {
        let cancel = CancellationToken::new();
        ChatRequest {
            account: self.account.clone(),
            channel: self.channel.clone(),
            request: Some(Request {
                method,
                path,
                headers: headers.into_iter().collect(),
                body: body.unwrap_or_default(),
            }),
            reply: Arc::default(),
            _drop: cancel.clone().drop_guard(),
            cancel,
        }
    }
}

/// One request and its answer, read piece by piece.
#[class]
pub struct ChatRequest {
    account: String,
    channel: Arc<Channel>,
    request: Option<Request>,
    reply: Arc<Mutex<Option<Reply>>>,
    cancel: CancellationToken,
    _drop: DropGuard,
}

#[class]
impl ChatRequest {
    /// Sends the request, once; resolves with the status of the answer.
    pub async fn respond(this: Instance<Self>) -> Result<u32, JsError> {
        let (account, channel, request, slot, cancel) = this.with_mut(|this| {
            (
                this.account.clone(),
                this.channel.clone(),
                this.request.take(),
                this.reply.clone(),
                this.cancel.clone(),
            )
        });
        let mut retried = false;
        let mut request =
            request.ok_or_else(|| js_error(ChannelError::UnsupportedRequest("it was sent")))?;
        let mut rejected = None;
        loop {
            let read = access(Some(account.clone()), None, rejected.take());
            let (credential, retry) = match on_network(read).await.map_err(js_error)? {
                SignIn::In(credential) => (credential, false),
                SignIn::Renewable(credential) => (credential, true),
                SignIn::Out => return Err(failure("signed-out", "This account is not signed in.")),
                SignIn::Disabled => {
                    return Err(failure("deviceDisabled", "This device was disabled."))
                }
                SignIn::Later => return Err(failure("renewal", "Could not renew the sign-in.")),
                SignIn::Locked => return Err(failure("locked", "The sign-in cannot be read now.")),
            };
            let (reply, used, sent) = until_cancelled(cancel.clone(), {
                let channel = channel.clone();
                async move {
                    let reply = channel.send(&request, Some(&credential)).await?;
                    Ok((reply, credential, request))
                }
            })
            .await?;
            if reply.status != 401 || !retry {
                let status = reply.status.into();
                *slot.lock().await = Some(reply);
                return Ok(status);
            }
            if retried {
                return Err(failure(
                    "renewal",
                    "The service refused the renewed sign-in.",
                ));
            }
            retried = true;
            rejected = Some(used);
            request = sent;
        }
    }

    /// The next piece of the answer's body, or nothing after its sealed end.
    pub async fn read(this: Instance<Self>) -> Result<Option<Vec<u8>>, JsError> {
        let (slot, cancel) = this.with(|this| (this.reply.clone(), this.cancel.clone()));
        until_cancelled(cancel, async move {
            match slot.lock().await.as_mut() {
                Some(reply) => reply.read().await,
                None => Err(ChannelError::UnsupportedRequest("it has no answer yet")),
            }
        })
        .await
    }

    /// Stops the request and closes its connection.
    pub fn cancel(&self) {
        self.cancel.cancel();
        // A read in progress holds the lock, and ends by itself.
        if let Ok(mut reply) = self.reply.try_lock() {
            reply.take();
        }
    }
}

async fn until_cancelled<T: Send + 'static>(
    cancel: CancellationToken,
    work: impl std::future::Future<Output = Result<T, ChannelError>> + Send + 'static,
) -> Result<T, JsError> {
    let done = on_network(async move { cancel.run_until_cancelled(work).await }).await;
    match done.map_err(js_error)? {
        Some(result) => result.map_err(js_error),
        None => Err(failure("cancelled", "The request was stopped.")),
    }
}

/// The receipts of the gateways that wrote the replies.
#[module]
pub struct ChatReceipts;

#[module]
impl ChatReceipts {
    /// Why the receipt proves nothing. `report` is the gateway's, for `nonce`;
    /// `releases` are the accepted ones. Fails when that could not be found out now.
    pub async fn refute(
        receipt: String,
        report: String,
        nonce: String,
        releases: Vec<String>,
    ) -> Result<Option<String>, JsError> {
        let receipt: Value =
            serde_json::from_str(&receipt).map_err(|error| failure("attestation", error))?;
        let verifier = verifier(&releases)?;
        on_network(async move {
            verifier
                .refute_receipt(&receipt, report.as_bytes(), &nonce)
                .await
        })
        .await
        .map_err(js_error)?
        .map_err(js_error)
    }
}

/// The codes of the web client's `OhttpError`, and `network`.
fn js_error(error: ChannelError) -> JsError {
    let code = match error {
        ChannelError::Attestation(_) => "attestation",
        ChannelError::Clock(_) => "clock",
        ChannelError::OhttpKey => "ohttp-key",
        ChannelError::Date => "date",
        ChannelError::Refused(_) => "refused",
        ChannelError::Incomplete => "incomplete",
        ChannelError::InvalidResponse => "invalid-response",
        ChannelError::UnsupportedRequest(_) => "unsupported-request",
        ChannelError::Network => "network",
    };
    let status = match error {
        ChannelError::Refused(status) => Some(status),
        _ => None,
    };
    let error = failure(code, error);
    match status {
        Some(status) => error.with("status", u32::from(status)),
        None => error,
    }
}
