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
    http::{HeaderName, StatusCode, header},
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
        .route("/v1/chat/completions", post(completions))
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

fn hash(bytes: impl AsRef<[u8]>) -> String {
    format!("sha256:{}", hex::encode(Sha256::digest(bytes)))
}

async fn attestation(
    State(gateway): State<Gateway>,
    Query(query): Query<HashMap<String, String>>,
) -> Json<Value> {
    Json(gateway.machine.report(&query["nonce"], gateway.keyset))
}

async fn receipt(State(gateway): State<Gateway>, Path(id): Path<String>) -> Response {
    match gateway.receipts.lock().unwrap().get(&id) {
        Some(receipt) => Json(receipt).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn models() -> Json<Value> {
    let sized = |id: &str, name: &str, size: u32| json!({ "id": id, "name": name, "input_modalities": ["text", "image"], "context_length": size });
    let model = |id, name| sized(id, name, 100_000);
    Json(json!({ "data": [
        model("echo", "Echo"),
        model("slow", "Slow"),
        model("long", "Long"),
        model("forged", "Forged receipt"),
        model("poor", "No credit"),
        sized("small", "Small", 1_000),
    ] }))
}

impl Gateway {
    fn sign(&self, id: &str, model: &str, sent: &[u8], received: &[u8]) -> Value {
        let mut receipt = json!({
            "api_version": "aci/1",
            "receipt_id": id,
            "model": model,
            "workload_keyset_digest": workload_keyset_digest(&self.keyset).unwrap(),
            "endpoint": "/v1/chat/completions",
            "method": "POST",
            "served_at": now(),
            "event_log": [
                { "type": "request.received", "body_hash": hash(sent) },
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
        receipt
    }
}

/// `echo` repeats the last message at once, `slow` counts to 60 in twelve seconds
/// and `long` to 60 in four minutes, with a pause of 80 seconds after 30.
/// `forged` signs its receipt wrongly and `poor` has no credit. For `small` a character
/// is a token, and it tells how the first question it reads begins.
async fn completions(State(gateway): State<Gateway>, body: Bytes) -> Response {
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
    if request["stream"] != true {
        let answer = json!({ "choices": [{ "message": { "content": "A title from the model" } }] });
        return Json(answer).into_response();
    }
    let model = request["model"].as_str().unwrap_or_default().to_owned();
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
    let mut id = [0; 8];
    getrandom::fill(&mut id).unwrap();
    let id = hex::encode(id);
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
        if model == "slow" || model == "long" {
            for number in 1..=60 {
                let wait = match (model.as_str(), number) {
                    ("slow", _) => 200,
                    (_, 31) => 80_000,
                    _ => 2_700,
                };
                tokio::time::sleep(Duration::from_millis(wait)).await;
                yield event(delta(json!({ "content": format!("n{number} ") })));
            }
        } else {
            yield event(delta(json!({ "content": format!("You said: {asked}{begins}") })));
        }
        yield event(json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }).to_string());
        yield event(json!({ "choices": [], "usage": { "prompt_tokens": used, "completion_tokens": 7 } }).to_string());
        let done = event("[DONE]".into());
        let receipt = gateway.sign(&receipt_id, &model, &body, &received);
        gateway.receipts.lock().unwrap().insert(receipt_id.clone(), receipt);
        yield done;
    };
    let headers = [
        (header::CONTENT_TYPE, "text/event-stream".to_owned()),
        (HeaderName::from_static("x-receipt-id"), id),
    ];
    (headers, Body::from_stream(stream)).into_response()
}
