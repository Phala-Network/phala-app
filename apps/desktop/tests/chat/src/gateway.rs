//! A model gateway that proves itself and signs its receipts. Its models are scripts.

use std::collections::HashMap;
use std::io;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aci_protocol::{identity::workload_keyset_digest, receipt::receipt_signing_input};
use aws_lc_rs::signature::{Ed25519KeyPair, KeyPair};
use axum::{
    Json, Router,
    body::{Body, Bytes},
    extract::{Path, Query, State},
    http::{HeaderMap, HeaderName, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use rcgen::PublicKeyData;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use test_hardware::{Machine, Vendor};
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::{
    TlsAcceptor,
    rustls::{ServerConfig, crypto::aws_lc_rs::default_provider},
    server::TlsStream,
};

#[derive(Clone)]
struct Gateway {
    machine: Machine,
    keyset: Value,
    signing_key: Arc<Ed25519KeyPair>,
    receipts: Arc<Mutex<HashMap<String, Value>>>,
}

/// Its address, and its release.
pub async fn serve(vendor: &Vendor) -> (SocketAddr, Value) {
    let machine = Machine::running(vendor, "gateway");
    let made = rcgen::generate_simple_self_signed(vec!["127.0.0.1".into()]).unwrap();
    let spki = hex::encode(Sha256::digest(made.signing_key.subject_public_key_info()));
    let config = ServerConfig::builder_with_provider(Arc::new(default_provider()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![made.cert.der().clone()],
            made.signing_key.serialize_der().try_into().unwrap(),
        )
        .unwrap();
    let signing_key = Ed25519KeyPair::generate().unwrap();
    let release = machine.measurements(Some(json!({ "127.0.0.1": spki })));
    let gateway = Gateway {
        machine,
        keyset: json!({
            "subject": null,
            "not_after": now() + 24 * 60 * 60,
            "receipt_signing_keys": [{
                "key_id": "receipts", "algo": "ed25519",
                "public_key": hex::encode(signing_key.public_key()),
            }],
            "e2ee_public_keys": [],
            "tls_public_keys": [{ "spki_sha256": spki }],
        }),
        signing_key: Arc::new(signing_key),
        receipts: Arc::default(),
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router = Router::new()
        .route("/v1/aci/attestation", get(attestation))
        .route("/v1/aci/receipts/{id}", get(receipt))
        .route("/v1/models", get(models))
        .route("/v1/accepted-releases", get(accepted_releases))
        .route("/v1/chat/completions", post(completions))
        .route("/v1/audio/transcriptions", post(transcriptions))
        .layer(axum::extract::DefaultBodyLimit::disable())
        .with_state(gateway);
    let port = Port(listener, Arc::new(config).into());
    tokio::spawn(async move { axum::serve(port, router).await });
    (address, release)
}

struct Port(TcpListener, TlsAcceptor);

impl axum::serve::Listener for Port {
    type Io = TlsStream<TcpStream>;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        loop {
            if let Ok((stream, address)) = self.0.accept().await
                && let Ok(stream) = self.1.accept(stream).await
            {
                return (stream, address);
            }
        }
    }

    fn local_addr(&self) -> io::Result<SocketAddr> {
        self.0.local_addr()
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

fn new_id() -> String {
    let mut id = [0; 8];
    getrandom::fill(&mut id).unwrap();
    hex::encode(id)
}

fn hash(bytes: impl AsRef<[u8]>) -> String {
    format!("sha256:{}", hex::encode(Sha256::digest(bytes)))
}

async fn attestation(
    State(gateway): State<Gateway>,
    Query(query): Query<HashMap<String, String>>,
) -> Json<Value> {
    let mut report = gateway.machine.report(&query["nonce"], gateway.keyset);
    report["service_capabilities"]["supported_multipart_constraint_endpoints"] =
        json!(["/v1/audio/transcriptions"]);
    Json(report)
}

async fn receipt(State(gateway): State<Gateway>, Path(id): Path<String>) -> Response {
    match gateway.receipts.lock().unwrap().get(&id) {
        Some(receipt) => Json(receipt).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

/// The list of releases that it holds its models to: all of them but `loose`.
async fn accepted_releases() -> Json<Value> {
    let models = [
        "echo", "slow", "long", "forged", "unproven", "poor", "small", "curious", "writer",
        "speech",
    ];
    Json(json!({
        "verified_at": now(),
        "list": {
            "schema": "accepted-releases/v1",
            "workloads": { "scripts": { "models": models, "enforce": true } },
        },
    }))
}

async fn models() -> Json<Value> {
    let sized = |id: &str, name: &str, size: u32| json!({ "id": id, "name": name, "input_modalities": ["text", "image"], "context_length": size });
    let model = |id, name| sized(id, name, 100_000);
    let mut curious = model("curious", "Curious");
    curious["supported_features"] = json!(["tools"]);
    Json(json!({ "data": [
        model("echo", "Echo"),
        model("slow", "Slow"),
        model("long", "Long"),
        model("forged", "Forged receipt"),
        model("unproven", "No receipt"),
        model("poor", "No credit"),
        model("loose", "Any machine"),
        sized("small", "Small", 1_000),
        curious,
        model("writer", "Writer"),
    ] }))
}

impl Gateway {
    /// Makes the receipt that is asked for by this id.
    fn sign(&self, id: String, endpoint: &str, model: &str, sent: &[u8], received: &[u8]) {
        let mut receipt = json!({
            "api_version": "aci/1",
            "receipt_id": id,
            "model": model,
            "workload_keyset_digest": workload_keyset_digest(&self.keyset).unwrap(),
            "endpoint": endpoint,
            "method": "POST",
            "served_at": now(),
            "event_log": [
                { "type": "request.received", "body_hash": hash(sent) },
                { "type": "route.selected", "target_route_id": format!("stand-in:{model}") },
                { "type": "upstream.verified", "result": "verified", "required": true },
                { "type": "response.returned", "body_hash": hash(received) },
            ],
            "key_id": "receipts",
        });
        let mut signature = self
            .signing_key
            .sign(&receipt_signing_input(&receipt).unwrap())
            .as_ref()
            .to_vec();
        if model == "forged" {
            signature[0] ^= 1;
        }
        receipt["signature"] = hex::encode(signature).into();
        self.receipts.lock().unwrap().insert(id, receipt);
    }
}

/// What replies are made of: text in two scripts, a list, code, a table, a formula and emoji.
const PROSE: &str = concat!(include_str!("prose.txt"), "\n");

/// `echo` repeats the last message at once, `slow` counts to 60 in twelve seconds
/// and `long` to 60 in four minutes, with a pause of 80 seconds after 30.
/// `forged` signs its receipt wrongly, `unproven` gives none and `poor` has no credit. For `small` a character
/// is a token, and it tells how the first question it reads begins. `curious` searches
/// for the question if it may, and then repeats what it found. `writer` is asked for
/// "4000 characters, 300 a second", and gives `PROSE` over and over, first as its thoughts
/// when they are asked for too.
async fn completions(State(gateway): State<Gateway>, headers: HeaderMap, body: Bytes) -> Response {
    let request: Value = serde_json::from_slice(&body).unwrap();
    let last = request["messages"]
        .as_array()
        .and_then(|messages| messages.last())
        .cloned();
    let asked = last.map_or(Value::Null, |message| message["content"].clone());
    let asked = match asked {
        Value::Array(parts) => parts
            .iter()
            .filter_map(|part| part["text"].as_str())
            .collect::<Vec<_>>()
            .join(" "),
        text => text.as_str().unwrap_or_default().to_owned(),
    };
    // Tells what the key pays with: `sign_in` writes it into the key.
    let asked = if asked == "Who pays?" {
        let key = headers[header::AUTHORIZATION].to_str().unwrap();
        let mut parts = key.split('.').skip(1);
        let (place, funding) = (parts.next(), parts.next());
        format!(
            "{} {}",
            place.unwrap_or_default(),
            funding.unwrap_or_default()
        )
    } else {
        asked
    };
    let model = request["model"].as_str().unwrap_or_default().to_owned();
    if request["stream"] != true {
        let answer = json!({ "choices": [{ "message": { "content": "A title from the model" } }] });
        let answer = answer.to_string();
        let id = new_id();
        gateway.sign(
            id.clone(),
            "/v1/chat/completions",
            &model,
            &body,
            answer.as_bytes(),
        );
        return ([(HeaderName::from_static("x-receipt-id"), id)], answer).into_response();
    }
    if model == "poor" {
        let error = json!({ "error": { "message": "no credit", "code": "insufficient_quota" } });
        return (StatusCode::PAYMENT_REQUIRED, Json(error)).into_response();
    }
    let sent = request["messages"].as_array().cloned().unwrap_or_default();
    let texts = sent.iter().map(|message| {
        (
            &message["role"],
            message["content"].as_str().unwrap_or_default(),
        )
    });
    let (used, begins) = if model == "small" {
        let first = texts.clone().find(|(role, _)| **role == "user");
        let begins = first.map_or("", |(_, text)| text.split(':').next().unwrap_or_default());
        let used = texts.map(|(_, text)| text.len()).sum();
        (used, format!(" I read from: {begins}"))
    } else {
        // Shows that a file came with the instructions.
        let word = texts
            .filter(|(role, _)| **role == "system")
            .find_map(|(_, text)| text.split("The code word is ").nth(1)?.split('.').next());
        (
            9,
            word.map_or(String::new(), |word| format!(" I know the word {word}")),
        )
    };
    // The app asks what the user may want to ask next.
    let asks_next = sent.iter().any(|message| {
        let text = message["content"].as_str().unwrap_or_default();
        message["role"] == "system" && text.starts_with("The next message shows the end of a chat")
    });
    // What `curious` wants to search for, until it has found something.
    let query = (model == "curious"
        && request["tools"].is_array()
        && sent.last().is_some_and(|last| last["role"] == "user"))
    .then(|| json!({ "query": asked }).to_string());
    let id = new_id();
    let receipt_id = id.clone();
    let stream = async_stream::stream! {
        let mut received = Vec::new();
        let mut event = |value: String| {
            let line = format!("data: {value}\n\n");
            received.extend_from_slice(line.as_bytes());
            Ok::<_, io::Error>(Bytes::from(line))
        };
        let delta = |delta: Value| json!({ "choices": [{ "delta": delta, "finish_reason": null }] }).to_string();
        yield event(delta(json!({ "reasoning_content": "Thinking." })));
        if model == "writer" {
            let mut numbers = asked.split(' ').filter_map(|word| word.parse::<usize>().ok());
            let (length, speed) = (numbers.next().unwrap_or(1_000), numbers.next().unwrap_or(300));
            let text: Vec<char> = PROSE.chars().cycle().take(length).collect();
            let kinds: &[&str] = if asked.contains("thoughts") { &["reasoning_content", "content"] } else { &["content"] };
            // Four characters are about a token.
            let mut clock = tokio::time::interval(Duration::from_micros(4_000_000 / speed as u64));
            for kind in kinds {
                for token in text.chunks(4) {
                    clock.tick().await;
                    let text: String = token.iter().collect();
                    yield event(delta(json!({ (*kind): text })));
                }
            }
        } else if model == "slow" || model == "long" {
            for number in 1..=60 {
                let wait = match (model.as_str(), number) {
                    ("slow", _) => 400,
                    (_, 31) => 80_000,
                    _ => 2_700,
                };
                tokio::time::sleep(Duration::from_millis(wait)).await;
                yield event(delta(json!({ "content": format!("n{number} ") })));
            }
        } else if asks_next {
            let next = if asked.contains("Suggest something") { "And an otter?" } else { "NONE" };
            yield event(delta(json!({ "content": next })));
        } else if let Some(query) = &query {
            let call = json!({ "index": 0, "id": "call", "type": "function", "function": { "name": "web_search", "arguments": query } });
            yield event(delta(json!({ "tool_calls": [call] })));
        } else if let Some((_, passage)) = asked.split_once("<passage>\n") {
            // A passage of a document, to be written anew.
            let passage = passage.trim_end_matches("\n</passage>");
            yield event(delta(json!({ "content": format!("Better: {passage}") })));
        } else {
            yield event(delta(json!({ "content": format!("You said: {asked}{begins}") })));
        }
        let reason = if query.is_some() { "tool_calls" } else { "stop" };
        yield event(json!({ "choices": [{ "delta": {}, "finish_reason": reason }] }).to_string());
        yield event(json!({ "choices": [], "usage": { "prompt_tokens": used, "completion_tokens": 7 } }).to_string());
        let done = event("[DONE]".into());
        if model != "unproven" {
            gateway.sign(receipt_id, "/v1/chat/completions", &model, &body, &received);
        }
        yield done;
    };
    let headers = [
        (header::CONTENT_TYPE, "text/event-stream".to_owned()),
        (HeaderName::from_static("x-receipt-id"), id),
    ];
    (headers, Body::from_stream(stream)).into_response()
}

/// Hears the same in every recording, and tells its media type.
async fn transcriptions(State(gateway): State<Gateway>, body: Bytes) -> impl IntoResponse {
    let form = String::from_utf8_lossy(&body);
    let kind = form.split("Content-Type: ").nth(1);
    let kind = kind
        .and_then(|rest| rest.lines().next())
        .unwrap_or_default();
    let answer = json!({ "text": format!("Spoken as {kind}."), "usage": { "type": "duration", "seconds": 1 } });
    let answer = answer.to_string();
    let id = new_id();
    gateway.sign(
        id.clone(),
        "/v1/audio/transcriptions",
        "speech",
        &body,
        answer.as_bytes(),
    );
    ([(HeaderName::from_static("x-receipt-id"), id)], answer)
}
