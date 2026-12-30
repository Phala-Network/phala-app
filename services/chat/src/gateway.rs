//! Calls to the inference gateway. A model request is sent once and never
//! again, and nothing the gateway says about a failure is passed on or logged.

use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use futures_util::{Stream, StreamExt};
use reqwest::{Client, Response, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json, value::RawValue};
use sha2::{Digest, Sha256};
use sse_stream::{Sse, SseByteStream};
use zeroize::Zeroizing;

use crate::error::ErrorKind;

/// Silence after which a reply counts as lost. Reasoning models think long.
const SILENCE: Duration = Duration::from_secs(300);
/// The receipt is issued once the stream is complete.
const RECEIPT_TRIES: u32 = 5;
const REASON_LENGTH: usize = 64;

type Result<T> = std::result::Result<T, ErrorKind>;

pub fn http_client() -> reqwest::Result<Client> {
    Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        // A model request must never be sent a second time.
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(SILENCE)
        .build()
}

pub struct Gateway {
    http: Client,
    root: Url,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub input_tokens: u64,
    pub output_tokens: u64,
}

/// Why the model stopped writing.
#[derive(Debug, PartialEq)]
pub struct Finish {
    /// It reached its output limit.
    pub truncated: bool,
    /// The model's own word, unless it is the usual end or the limit.
    pub reason: Option<String>,
}

#[derive(Debug, Default, PartialEq)]
pub struct Chunk {
    pub reasoning: Option<String>,
    pub text: Option<String>,
    pub finished: Option<Finish>,
    pub usage: Option<Usage>,
}

/// One streamed model response.
pub struct Reply {
    events: Pin<Box<dyn Stream<Item = std::result::Result<Sse, sse_stream::Error>> + Send>>,
    received: Arc<Mutex<Sha256>>,
    sent: [u8; 32],
    receipt_id: Option<String>,
}

/// What a receipt must name: the bodies of one complete exchange.
pub struct Exchange {
    sent: [u8; 32],
    received: [u8; 32],
    receipt_id: Option<String>,
}

impl Gateway {
    pub fn new(http: Client, root: Url) -> Self {
        Self { http, root }
    }

    fn url(&self, path: &[&str]) -> Url {
        let mut url = self.root.clone();
        if let Ok(mut segments) = url.path_segments_mut() {
            segments.pop_if_empty().extend(path);
        }
        url
    }

    /// The gateway's model list, unchanged.
    pub async fn models(&self, credential: &str) -> Result<Bytes> {
        let response = self
            .http
            .get(self.url(&["models"]))
            .bearer_auth(credential)
            .timeout(Duration::from_secs(30))
            .send()
            .await
            .map_err(|_| ErrorKind::Service)?;
        accepted(response)
            .await?
            .bytes()
            .await
            .map_err(|_| ErrorKind::Service)
    }

    /// Asks the model. Dropping the reply closes the connection, which stops it.
    pub async fn reply(
        &self,
        credential: &str,
        model: &str,
        messages: &[Box<RawValue>],
    ) -> Result<Reply> {
        let body = Zeroizing::new(
            serde_json::to_vec(&json!({
                "model": model,
                "messages": messages,
                "stream": true,
                "stream_options": { "include_usage": true },
                "provider": { "aci_verified": true },
            }))
            .map_err(|_| ErrorKind::InvalidRequest)?,
        );
        let sent = Sha256::digest(&body[..]).into();
        let response = self.post(credential, body).await?;
        let receipt_id = response
            .headers()
            .get("x-receipt-id")
            .and_then(|id| id.to_str().ok())
            .map(str::to_owned);
        let received = Arc::new(Mutex::new(Sha256::new()));
        let hash = received.clone();
        let bytes = response.bytes_stream().inspect(move |chunk| {
            if let Ok(chunk) = chunk {
                hash.lock()
                    .expect("the hash lock is never poisoned")
                    .update(chunk);
            }
        });
        Ok(Reply {
            events: Box::pin(SseByteStream::new(bytes)),
            received,
            sent,
            receipt_id,
        })
    }

    /// One short answer, read whole.
    pub async fn answer(&self, credential: &str, model: &str, prompt: &str) -> Result<String> {
        #[derive(Deserialize)]
        struct Answer {
            choices: Vec<Choice>,
        }
        #[derive(Deserialize)]
        struct Choice {
            message: Message,
        }
        #[derive(Deserialize)]
        struct Message {
            content: Option<String>,
        }
        let body = serde_json::to_vec(&json!({
            "model": model,
            "messages": [{ "role": "user", "content": prompt }],
            // Leaves room for a model that reasons first.
            "max_tokens": 1000,
            "provider": { "aci_verified": true },
        }))
        .map_err(|_| ErrorKind::InvalidRequest)?;
        let response = self.post(credential, Zeroizing::new(body)).await?;
        let answer: Answer = response.json().await.map_err(|_| ErrorKind::Service)?;
        answer
            .choices
            .into_iter()
            .find_map(|choice| choice.message.content)
            .ok_or(ErrorKind::Service)
    }

    async fn post(&self, credential: &str, body: Zeroizing<Vec<u8>>) -> Result<Response> {
        let response = self
            .http
            .post(self.url(&["chat", "completions"]))
            .bearer_auth(credential)
            .header("content-type", "application/json")
            .body(Bytes::from_owner(body))
            .send()
            .await
            .map_err(|_| ErrorKind::Service)?;
        accepted(response).await
    }

    /// The signed receipt of a complete reply, if it is about these very bytes.
    pub async fn receipt(&self, credential: &str, exchange: &Exchange) -> Option<Value> {
        let url = self.url(&["aci", "receipts", exchange.receipt_id.as_deref()?]);
        for attempt in 0..RECEIPT_TRIES {
            tokio::time::sleep(Duration::from_millis(200) * attempt).await;
            let response = self
                .http
                .get(url.clone())
                .bearer_auth(credential)
                .timeout(Duration::from_secs(10))
                .send()
                .await;
            if let Ok(response) = response
                && response.status() == StatusCode::OK
                && let Ok(receipt) = response.json::<Value>().await
            {
                return matches(&receipt, exchange).then_some(receipt);
            }
        }
        None
    }
}

/// Whether a receipt names the bodies sent and received.
fn matches(receipt: &Value, exchange: &Exchange) -> bool {
    let hash_of = |kind: &str| {
        receipt["event_log"]
            .as_array()?
            .iter()
            .find(|event| event["type"] == kind)?["body_hash"]
            .as_str()
    };
    let named = |hash: [u8; 32]| format!("sha256:{}", hex::encode(hash));
    hash_of("request.received") == Some(&named(exchange.sent))
        && hash_of("response.returned") == Some(&named(exchange.received))
}

impl Reply {
    /// The next piece, or nothing once the response is complete.
    pub async fn next(&mut self) -> Result<Option<Chunk>> {
        while let Some(event) = self.events.next().await {
            let event = event.map_err(|_| ErrorKind::Service)?;
            match event.data.as_deref() {
                // Read on to the end: the receipt covers every byte.
                None | Some("" | "[DONE]") => {}
                Some(data) => return parse_chunk(data).map(Some),
            }
        }
        Ok(None)
    }

    /// Closes the connection.
    pub fn close(self) -> Exchange {
        let received = self
            .received
            .lock()
            .expect("the hash lock is never poisoned");
        Exchange {
            sent: self.sent,
            received: received.clone().finalize().into(),
            receipt_id: self.receipt_id.clone(),
        }
    }
}

fn parse_chunk(data: &str) -> Result<Chunk> {
    #[derive(Deserialize)]
    struct Wire {
        #[serde(default)]
        choices: Vec<Choice>,
        usage: Option<WireUsage>,
        error: Option<Value>,
    }
    #[derive(Deserialize)]
    struct Choice {
        #[serde(default)]
        delta: Delta,
        finish_reason: Option<String>,
    }
    #[derive(Default, Deserialize)]
    struct Delta {
        content: Option<String>,
        // Servers name the reasoning text either way.
        reasoning_content: Option<String>,
        reasoning: Option<String>,
    }
    #[derive(Deserialize)]
    struct WireUsage {
        prompt_tokens: u64,
        completion_tokens: u64,
    }
    let wire: Wire = serde_json::from_str(data).map_err(|_| ErrorKind::Service)?;
    // An error after the headers were sent arrives inside the stream.
    if let Some(error) = wire.error {
        return Err(failure(None, &error));
    }
    let mut chunk = Chunk {
        usage: wire.usage.map(|usage| Usage {
            input_tokens: usage.prompt_tokens,
            output_tokens: usage.completion_tokens,
        }),
        ..Chunk::default()
    };
    if let Some(choice) = wire.choices.into_iter().next() {
        let filled = |text: Option<String>| text.filter(|text| !text.is_empty());
        let Delta {
            content,
            reasoning_content,
            reasoning,
        } = choice.delta;
        chunk.text = filled(content);
        chunk.reasoning = filled(reasoning_content).or(filled(reasoning));
        chunk.finished = match choice.finish_reason.as_deref() {
            None => None,
            // The model broke off, which some servers say only here.
            Some("error") => return Err(ErrorKind::Service),
            Some(reason) => Some(Finish {
                truncated: reason == "length",
                reason: (!["stop", "length"].contains(&reason))
                    .then(|| reason.chars().take(REASON_LENGTH).collect()),
            }),
        };
    }
    Ok(chunk)
}

async fn accepted(response: Response) -> Result<Response> {
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    let body: Value = response.json().await.unwrap_or_default();
    Err(failure(Some(status), &body["error"]))
}

fn failure(status: Option<StatusCode>, error: &Value) -> ErrorKind {
    let declared = |names: &[&str]| {
        [&error["code"], &error["type"]]
            .into_iter()
            .any(|value| value.as_str().is_some_and(|value| names.contains(&value)))
    };
    if status == Some(StatusCode::PAYMENT_REQUIRED)
        || declared(&[
            "insufficient_quota",
            "credit_balance_exhausted",
            "insufficient_credits",
        ])
    {
        ErrorKind::Quota
    } else if status == Some(StatusCode::TOO_MANY_REQUESTS) || declared(&["rate_limit_exceeded"]) {
        ErrorKind::RateLimit
    } else if declared(&["upstream_verification_failed", "session_not_accepted"]) {
        ErrorKind::Verification
    } else if declared(&["context_length_exceeded"]) {
        ErrorKind::ContextTooLong
    } else if declared(&["model_not_found"]) {
        ErrorKind::ModelUnavailable
    } else {
        match status {
            Some(StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) => ErrorKind::Unauthorized,
            Some(StatusCode::PAYLOAD_TOO_LARGE) => ErrorKind::TooLarge,
            Some(status) if status.is_client_error() => ErrorKind::InvalidRequest,
            _ => ErrorKind::Service,
        }
    }
}
