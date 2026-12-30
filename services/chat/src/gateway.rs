//! Calls to the inference gateway. A model request is sent once and never
//! again, and nothing the gateway says about a failure is passed on or logged.

use std::io;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::{Bytes, BytesMut};
use futures_util::{Stream, StreamExt, stream};
use reqwest::{Body, Client, ClientBuilder, Response, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json, value::RawValue};
use sha2::{Digest, Sha256};
use sse_stream::{Sse, SseByteStream};
use zeroize::Zeroizing;

use crate::error::ErrorKind;
use crate::link::{Link, ProvenReport};
use crate::transcription::Form;

/// Silence after which a reply counts as lost. Reasoning models think long.
const SILENCE: Duration = Duration::from_secs(300);
/// The receipt is issued once the stream is complete.
const RECEIPT_TRIES: u32 = 5;
const REASON_LENGTH: usize = 64;
const MODELS_LIMIT: usize = 1024 * 1024;
const ANSWER_LIMIT: usize = 1024 * 1024;
const RECEIPT_LIMIT: usize = 64 * 1024;
const ERROR_LIMIT: usize = 64 * 1024;
/// One event of a streamed reply.
const FRAME_LIMIT: usize = 1024 * 1024;

type Result<T> = std::result::Result<T, ErrorKind>;

/// The settings of every client of the service.
pub fn client_builder() -> ClientBuilder {
    Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        // A model request must never be sent a second time.
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(SILENCE)
}

/// Reads a whole body, unless it is longer than this.
pub async fn read(mut response: Response, limit: usize) -> Result<Bytes> {
    let mut body = BytesMut::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| ErrorKind::Service)? {
        if body.len() + chunk.len() > limit {
            return Err(ErrorKind::Service);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body.freeze())
}

/// Ends a stream of events when one of them is too long, before it is collected.
#[derive(Default)]
struct FrameLimit {
    frame: usize,
    line: usize,
}

impl FrameLimit {
    fn admits(&mut self, chunk: &[u8]) -> bool {
        for byte in chunk {
            self.frame += 1;
            match byte {
                // An empty line ends an event.
                b'\n' => {
                    if self.line == 0 {
                        self.frame = 0;
                    }
                    self.line = 0;
                }
                b'\r' => {}
                _ => self.line += 1,
            }
            if self.frame > FRAME_LIMIT {
                return false;
            }
        }
        true
    }
}

pub struct Gateway {
    link: Link,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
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

/// A piece of a call of a tool; the pieces of the arguments add up. Of several
/// calls only the first counts.
#[derive(Debug, Default, PartialEq)]
pub struct Call {
    pub id: String,
    pub arguments: String,
}

#[derive(Debug, Default, PartialEq)]
pub struct Chunk {
    pub reasoning: Option<String>,
    pub text: Option<String>,
    pub call: Option<Call>,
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
    pub fn new(link: Link) -> Self {
        Self { link }
    }

    /// The report that attests the keyset of this digest.
    pub fn report(&self, digest: &str) -> Option<ProvenReport> {
        self.link.report(digest)
    }

    /// The gateway's model list, unchanged.
    pub async fn models(&self, credential: &str) -> Result<Bytes> {
        let request = |http: &Client, url| {
            http.get(url)
                .bearer_auth(credential)
                .timeout(Duration::from_secs(30))
        };
        let response = self.link.send(&["models"], request).await?;
        read(accepted(response).await?, MODELS_LIMIT).await
    }

    /// Asks the model. Dropping the reply closes the connection, which stops it.
    pub async fn reply(&self, credential: &str, body: Zeroizing<Vec<u8>>) -> Result<Reply> {
        let sent = Sha256::digest(&body[..]).into();
        let response = self.post(credential, body).await?;
        let receipt_id = receipt_id(&response);
        let received = Arc::new(Mutex::new(Sha256::new()));
        let hash = received.clone();
        let mut limit = FrameLimit::default();
        let bytes = response.bytes_stream().map(move |chunk| {
            let chunk = chunk.map_err(io::Error::other)?;
            if !limit.admits(&chunk) {
                return Err(io::Error::other("an event is too long"));
            }
            hash.lock()
                .expect("the hash lock is never poisoned")
                .update(&chunk);
            Ok(chunk)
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
        let answer = read(response, ANSWER_LIMIT).await?;
        let answer: Answer = serde_json::from_slice(&answer).map_err(|_| ErrorKind::Service)?;
        answer
            .choices
            .into_iter()
            .find_map(|choice| choice.message.content)
            .ok_or(ErrorKind::Service)
    }

    /// Has a recording transcribed, and returns the answer unread.
    pub async fn transcribe(&self, credential: &str, form: &Form) -> Result<(Bytes, Exchange)> {
        let request = |http: &Client, url| {
            let pieces = form.pieces.clone().map(Ok::<_, io::Error>);
            http.post(url)
                .bearer_auth(credential)
                .header("content-type", &form.content_type)
                // A form has no member for it.
                .header("x-aci-provider", r#"{"aci_verified":true}"#)
                .body(Body::wrap_stream(stream::iter(pieces)))
        };
        let path = ["audio", "transcriptions"];
        let response = accepted(self.link.send_with_header(&path, request).await?).await?;
        let receipt_id = receipt_id(&response);
        let answer = read(response, ANSWER_LIMIT).await?;
        let mut sent = Sha256::new();
        form.pieces.iter().for_each(|piece| sent.update(piece));
        let exchange = Exchange {
            sent: sent.finalize().into(),
            received: Sha256::digest(&answer).into(),
            receipt_id,
        };
        Ok((answer, exchange))
    }

    async fn post(&self, credential: &str, body: Zeroizing<Vec<u8>>) -> Result<Response> {
        let body = Bytes::from_owner(body);
        let request = |http: &Client, url| {
            http.post(url)
                .bearer_auth(credential)
                .header("content-type", "application/json")
                .body(body.clone())
        };
        let path = ["chat", "completions"];
        accepted(self.link.send(&path, request).await?).await
    }

    /// The signed receipt of a complete reply, if it is about these very bytes.
    pub async fn receipt(&self, credential: &str, exchange: &Exchange) -> Option<Value> {
        let path = ["aci", "receipts", exchange.receipt_id.as_deref()?];
        let request = |http: &Client, url| {
            http.get(url)
                .bearer_auth(credential)
                .timeout(Duration::from_secs(10))
        };
        for attempt in 0..RECEIPT_TRIES {
            tokio::time::sleep(Duration::from_millis(200) * attempt).await;
            if let Ok(response) = self.link.send(&path, request).await
                && response.status() == StatusCode::OK
                && let Ok(receipt) = read(response, RECEIPT_LIMIT).await
                && let Ok(receipt) = serde_json::from_slice::<Value>(&receipt)
            {
                if !matches(&receipt, exchange) {
                    return None;
                }
                if let Some(keyset) = receipt["workload_keyset_digest"].as_str() {
                    self.link.learn(keyset).await;
                }
                return Some(receipt);
            }
        }
        None
    }
}

/// A request for a streamed reply. Another call in the same run repeats it with
/// more messages.
#[derive(Default)]
pub struct ReplyRequest {
    /// Its JSON as far as the last message.
    opening: Zeroizing<Vec<u8>>,
}

impl ReplyRequest {
    /// `messages` is a JSON list that is not empty.
    pub fn new(model: &str, messages: &RawValue, added: Option<Value>) -> Self {
        let head = format!(r#"{{"model":{},"messages":"#, json!(model));
        let messages = messages.get();
        let messages = messages.strip_suffix(']').unwrap_or(messages);
        let added = added.map_or(String::new(), |added| format!(",{added}"));
        let opening = [head.as_bytes(), messages.as_bytes(), added.as_bytes()].concat();
        Self {
            opening: Zeroizing::new(opening),
        }
    }

    pub fn len(&self) -> usize {
        self.opening.len()
    }

    /// The body, with these messages besides, and the tool that the model may use.
    pub fn body(&self, added: &[Value], tool: Option<Value>) -> Zeroizing<Vec<u8>> {
        let mut rest = json!({
            "stream": true,
            "stream_options": { "include_usage": true },
            "provider": { "aci_verified": true },
        });
        if let Some(tool) = tool {
            rest["tools"] = json!([tool]);
            rest["parallel_tool_calls"] = false.into();
        }
        let added: String = added.iter().map(|added| format!(",{added}")).collect();
        let rest = rest.to_string();
        // The members of `rest` follow in the same object. Made in one piece, so
        // that growing leaves no copy behind.
        let pieces = [
            &self.opening[..],
            added.as_bytes(),
            b"],",
            &rest.as_bytes()[1..],
        ];
        Zeroizing::new(pieces.concat())
    }
}

fn receipt_id(response: &Response) -> Option<String> {
    let id = response.headers().get("x-receipt-id")?.to_str().ok()?;
    Some(id.to_owned())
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
        #[serde(default)]
        tool_calls: Option<Vec<WireCall>>,
    }
    #[derive(Deserialize)]
    struct WireCall {
        #[serde(default)]
        index: usize,
        id: Option<String>,
        function: Option<Function>,
    }
    #[derive(Deserialize)]
    struct Function {
        arguments: Option<String>,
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
            tool_calls,
        } = choice.delta;
        let mut calls = tool_calls.into_iter().flatten();
        chunk.call = calls.find(|call| call.index == 0).map(|call| Call {
            id: call.id.unwrap_or_default(),
            arguments: call
                .function
                .and_then(|function| function.arguments)
                .unwrap_or_default(),
        });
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
    let body = read(response, ERROR_LIMIT).await.unwrap_or_default();
    let body: Value = serde_json::from_slice(&body).unwrap_or_default();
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
            Some(StatusCode::REQUEST_TIMEOUT) => ErrorKind::Timeout,
            Some(StatusCode::PAYLOAD_TOO_LARGE) => ErrorKind::TooLarge,
            Some(status) if status.is_client_error() => ErrorKind::InvalidRequest,
            _ => ErrorKind::Service,
        }
    }
}
