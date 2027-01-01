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
use tokio::time::timeout;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::error::ErrorKind;
use crate::link::{Link, ProvenReport, To};
use crate::transcription::Form;

/// Silence after which a reply counts as lost. Reasoning models think long.
const SILENCE: Duration = Duration::from_secs(300);
/// The receipt is issued once the stream is complete.
const RECEIPT_TRIES: u32 = 5;
/// For all of them.
const RECEIPT_TIME: Duration = Duration::from_secs(15);
/// For the report behind a receipt.
const LEARN_TIME: Duration = Duration::from_secs(5);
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
    let length = response.content_length().unwrap_or_default();
    let mut body = BytesMut::with_capacity(limit.min(length as usize));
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
    link: Arc<Link>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub input_tokens: u64,
    pub output_tokens: u64,
}

/// How long the model thinks, as the gateway takes it.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Reasoning {
    Effort(String),
    /// For a model that has no efforts to choose from.
    Enabled(bool),
}

impl Reasoning {
    /// Whether the model offers it, by its entry in the gateway's catalog.
    fn is_offered(&self, entry: &Value) -> bool {
        let offer = &entry["reasoning"];
        match (self, offer.get("supported_efforts")) {
            (Self::Effort(effort), Some(Value::Array(efforts))) => {
                efforts.iter().any(|offered| offered == effort)
                    && (effort != "none" || offer["mandatory"] != true)
            }
            (Self::Enabled(_), None) => offer["mandatory"] == false,
            _ => false,
        }
    }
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
    pub name: String,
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
    model: String,
    sent: [u8; 32],
    receipt_id: Option<String>,
}

/// What a receipt must name: the model and the bodies of one complete exchange.
pub struct Exchange {
    model: String,
    sent: [u8; 32],
    received: [u8; 32],
    receipt_id: Option<String>,
}

impl Gateway {
    pub fn new(link: Link) -> Self {
        let link = Arc::new(link);
        Self { link }
    }

    /// The report that attests the keyset of this digest.
    pub fn report(&self, digest: &str) -> Option<ProvenReport> {
        self.link.report(digest)
    }

    /// The entries of the gateway's catalog whose models may get a prompt.
    pub async fn models(&self, credential: &str) -> Result<Vec<Value>> {
        #[derive(Deserialize)]
        struct Catalog {
            data: Vec<Value>,
        }
        let request = |http: &Client, url| {
            http.get(url)
                .bearer_auth(credential)
                .timeout(Duration::from_secs(30))
        };
        let response = self.link.send(To::Gateway, &["models"], request).await?;
        let catalog = read(accepted(response).await?, MODELS_LIMIT).await?;
        let Catalog { mut data } =
            serde_json::from_slice(&catalog).map_err(|_| ErrorKind::Service)?;
        let held = self.link.held().await?;
        let is_held = |id: &str| held.contains(&id.to_ascii_lowercase());
        data.retain(|entry| entry["id"].as_str().is_some_and(is_held));
        Ok(data)
    }

    /// How many tokens the model reads and writes at most, if the catalog says so.
    pub async fn context_length(&self, credential: &str, model: &str) -> Option<u64> {
        let models = self.models(credential).await.ok()?;
        let entry = models.iter().find(|entry| {
            let id = entry["id"].as_str();
            id.is_some_and(|id| id.eq_ignore_ascii_case(model))
        });
        entry?["context_length"].as_u64()
    }

    /// Refuses a setting that the model does not offer. The gateway may pass it on
    /// all the same.
    pub async fn check_reasoning(
        &self,
        credential: &str,
        model: &str,
        reasoning: &Reasoning,
    ) -> Result<()> {
        let models = self.models(credential).await?;
        let is_asked = |entry: &&Value| {
            let id = entry["id"].as_str();
            id.is_some_and(|id| id.eq_ignore_ascii_case(model))
        };
        let entry = models.iter().find(is_asked);
        if !reasoning.is_offered(entry.ok_or(ErrorKind::ModelUnavailable)?) {
            return Err(ErrorKind::ReasoningUnsupported);
        }
        Ok(())
    }

    /// Asks the model that the body names. Dropping the reply closes the
    /// connection, which stops it.
    pub async fn reply(
        &self,
        credential: &str,
        model: &str,
        body: Zeroizing<Vec<u8>>,
    ) -> Result<Reply> {
        let sent = Sha256::digest(&body[..]).into();
        let response = self.post(credential, model, body).await?;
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
            model: model.to_owned(),
            sent,
            receipt_id,
        })
    }

    /// One short answer, read whole.
    pub async fn answer(
        &self,
        credential: &str,
        model: &str,
        prompt: &str,
    ) -> Result<(String, Exchange)> {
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
            "prompt_cache_key": Uuid::new_v4(),
        }))
        .map_err(|_| ErrorKind::InvalidRequest)?;
        let sent = Sha256::digest(&body).into();
        let response = self.post(credential, model, Zeroizing::new(body)).await?;
        let receipt_id = receipt_id(&response);
        let answer = read(response, ANSWER_LIMIT).await?;
        let exchange = Exchange {
            model: model.to_owned(),
            sent,
            received: Sha256::digest(&answer).into(),
            receipt_id,
        };
        let answer: Answer = serde_json::from_slice(&answer).map_err(|_| ErrorKind::Service)?;
        let mut texts = answer.choices.into_iter();
        let text = texts.find_map(|choice| choice.message.content);
        Ok((text.ok_or(ErrorKind::Service)?, exchange))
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
        let response = self
            .link
            .send(To::ModelByHeader(&form.model), &path, request);
        let response = accepted(response.await?).await?;
        let receipt_id = receipt_id(&response);
        let answer = read(response, ANSWER_LIMIT).await?;
        let mut sent = Sha256::new();
        form.pieces.iter().for_each(|piece| sent.update(piece));
        let exchange = Exchange {
            model: form.model.clone(),
            sent: sent.finalize().into(),
            received: Sha256::digest(&answer).into(),
            receipt_id,
        };
        Ok((answer, exchange))
    }

    async fn post(
        &self,
        credential: &str,
        model: &str,
        body: Zeroizing<Vec<u8>>,
    ) -> Result<Response> {
        let body = Bytes::from_owner(body);
        let request = |http: &Client, url| {
            http.post(url)
                .bearer_auth(credential)
                .header("content-type", "application/json")
                .body(body.clone())
        };
        let path = ["chat", "completions"];
        accepted(self.link.send(To::Model(model), &path, request).await?).await
    }

    /// The signed receipt of a complete reply, if it is about these very bytes and
    /// says that they went where they had to. Without one a reply counts as not
    /// proven.
    pub async fn receipt(&self, credential: &str, exchange: &Exchange) -> Option<Value> {
        let fetched = timeout(RECEIPT_TIME, self.fetch_receipt(credential, exchange));
        let receipt = fetched.await.ok()??;
        if let Some(keyset) = receipt["workload_keyset_digest"].as_str() {
            let (link, keyset) = (self.link.clone(), keyset.to_owned());
            // Goes on if it takes longer. Until the report is here, clients count the
            // reply as not proven.
            let learning = tokio::spawn(async move { link.learn(&keyset).await });
            let _ = timeout(LEARN_TIME, learning).await;
        }
        Some(receipt)
    }

    async fn fetch_receipt(&self, credential: &str, exchange: &Exchange) -> Option<Value> {
        let path = ["aci", "receipts", exchange.receipt_id.as_deref()?];
        let request = |http: &Client, url| {
            http.get(url)
                .bearer_auth(credential)
                .timeout(Duration::from_secs(5))
        };
        for attempt in 0..RECEIPT_TRIES {
            tokio::time::sleep(Duration::from_millis(200) * attempt).await;
            if let Ok(response) = self.link.send(To::Gateway, &path, request).await
                && response.status() == StatusCode::OK
                && let Ok(receipt) = read(response, RECEIPT_LIMIT).await
                && let Ok(receipt) = serde_json::from_slice::<Value>(&receipt)
            {
                if !proves(&receipt, exchange) {
                    tracing::warn!("a receipt does not prove its reply");
                    return None;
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
    /// Absent, the model's default applies.
    pub reasoning: Option<Reasoning>,
}

impl ReplyRequest {
    /// `messages` is a JSON list that is not empty.
    pub fn new(
        model: &str,
        messages: &RawValue,
        added: Option<Value>,
        reasoning: Option<Reasoning>,
    ) -> Self {
        let head = format!(r#"{{"model":{},"messages":"#, json!(model));
        let messages = messages.get();
        let messages = messages.strip_suffix(']').unwrap_or(messages);
        let added = added.map_or(String::new(), |added| format!(",{added}"));
        let opening = [head.as_bytes(), messages.as_bytes(), added.as_bytes()].concat();
        Self {
            opening: Zeroizing::new(opening),
            reasoning,
        }
    }

    pub fn len(&self) -> usize {
        self.opening.len()
    }

    /// The body, with these messages besides, and the tools that the model may use.
    pub fn body(&self, added: &[Value], tools: Vec<Value>, cache_key: &str) -> Zeroizing<Vec<u8>> {
        let mut rest = json!({
            "stream": true,
            "stream_options": { "include_usage": true },
            "provider": { "aci_verified": true },
            // Without one, the gateway would make its routing key from the content.
            "prompt_cache_key": cache_key,
        });
        if let Some(reasoning) = &self.reasoning {
            rest["reasoning"] = json!(reasoning);
        }
        if !tools.is_empty() {
            rest["tools"] = tools.into();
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

/// Whether a receipt names the bodies sent and received, the model that was asked,
/// a route to that model and only upstreams that were verified because they had to
/// be. By which name the upstream itself knows the model is not compared: no list
/// says what it must be.
fn proves(receipt: &Value, exchange: &Exchange) -> bool {
    let all = |kind: &str, holds: &dyn Fn(&Value) -> bool| {
        let events = receipt["event_log"].as_array().into_iter().flatten();
        let mut events = events.filter(|event| event["type"] == kind).peekable();
        events.peek().is_some() && events.all(holds)
    };
    let names = |hash: [u8; 32]| {
        let hash = format!("sha256:{}", hex::encode(hash));
        move |event: &Value| event["body_hash"] == hash.as_str()
    };
    let is_asked = |model: &str| model.eq_ignore_ascii_case(&exchange.model);
    all("request.received", &names(exchange.sent))
        && all("response.returned", &names(exchange.received))
        && receipt["model"].as_str().is_some_and(is_asked)
        && all("route.selected", &|event| {
            // `<upstream>:<model>`
            let route = event["target_route_id"].as_str();
            let model = route.and_then(|route| route.split_once(':'));
            model.is_some_and(|(_, model)| is_asked(model))
        })
        && all("upstream.verified", &|event| {
            event["result"] == "verified" && event["required"] == true
        })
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
        let received = self.received.lock();
        let received = received.expect("the hash lock is never poisoned").clone();
        Exchange {
            model: self.model,
            sent: self.sent,
            received: received.finalize().into(),
            receipt_id: self.receipt_id,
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
        name: Option<String>,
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
        chunk.call = calls.find(|call| call.index == 0).map(|call| {
            let (name, arguments) = call
                .function
                .map_or((None, None), |function| (function.name, function.arguments));
            Call {
                id: call.id.unwrap_or_default(),
                name: name.unwrap_or_default(),
                arguments: arguments.unwrap_or_default(),
            }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_receipt_must_say_that_the_asked_model_was_verified_as_demanded() {
        let exchange = Exchange {
            model: "phala/model".into(),
            sent: [1; 32],
            received: [2; 32],
            receipt_id: None,
        };
        let hash = |byte: &str| format!("sha256:{}", byte.repeat(32));
        let good = json!({ "model": "Phala/Model", "event_log": [
            { "type": "request.received", "body_hash": hash("01") },
            { "type": "route.selected", "target_route_id": "machine-7:phala/model" },
            { "type": "upstream.verified", "result": "verified", "required": true,
              "model_id": "any name" },
            { "type": "response.returned", "body_hash": hash("02") },
        ]});
        assert!(proves(&good, &exchange));
        for (place, wrong) in [
            ("/model", json!("phala/other")),
            ("/event_log/0/body_hash", hash("02").into()),
            ("/event_log/1/type", "unknown".into()),
            ("/event_log/1/target_route_id", "phala/model:other".into()),
            ("/event_log/2/type", "unknown".into()),
            ("/event_log/2/result", "failed".into()),
            ("/event_log/2/required", false.into()),
            ("/event_log/3/body_hash", Value::Null),
        ] {
            let mut changed = good.clone();
            *changed.pointer_mut(place).unwrap() = wrong;
            assert!(!proves(&changed, &exchange), "{place}");
        }
        // One good event does not cover for another.
        let mut twice = good.clone();
        let failed = json!({ "type": "upstream.verified", "result": "failed", "required": true });
        twice["event_log"].as_array_mut().unwrap().push(failed);
        assert!(!proves(&twice, &exchange));
    }
}
