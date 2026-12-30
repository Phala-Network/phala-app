//! A stand-in for the chat service: the part of `services/chat/openapi.yaml`
//! the phone's channel needs, behind the same seal, with runs that go on when
//! the phone leaves. It is test hardware and its replies are samples.
//!
//!     cargo run --example mock-service -- 8790 8791
//!
//! The first port has the service, the second what the hardware's vendor publishes.

use std::{
    collections::HashMap,
    convert::Infallible,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use aci_ohttp::{
    inner_request, normalize_host_domain, open_chunked, sealed_chunks, OhttpGatewayKey,
    CHUNKED_RESPONSE, KEYS,
};
use axum::{
    body::{Body, Bytes},
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::{get, post, put},
    Json, Router,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use futures_util::Stream;
use serde_json::{json, Value};
use test_hardware::{Machine, Vendor};
use tokio::{net::TcpListener, sync::watch};
use tower::ServiceExt;

const TOKEN: &str = "mock-token";

#[derive(Default)]
struct Run {
    words: Vec<String>,
    state: &'static str,
}

struct Mock {
    key: OhttpGatewayKey,
    machine: Machine,
    /// Hardware that no vendor the phone trusts has signed.
    impostor: Machine,
    on_impostor: AtomicBool,
    /// What a phone needs to trust `machine`.
    trust: Value,
    /// Each opened request: its method, path, and whether it carried a credential.
    seen: Mutex<Vec<(String, bool)>>,
    runs: Mutex<HashMap<String, watch::Sender<Run>>>,
}

#[derive(Clone)]
struct Service(Arc<Mock>);

#[tokio::main]
async fn main() -> std::io::Result<()> {
    let mut ports = std::env::args().skip(1);
    let mut listen = async || {
        let port = ports.next().expect("two ports");
        TcpListener::bind(format!("127.0.0.1:{port}")).await
    };
    let (listener, vendors) = (listen().await?, listen().await?);
    let vendor = Vendor::new();
    let machine = Machine::running(&vendor, "mock");
    let service = Service(Arc::new(Mock {
        key: OhttpGatewayKey::derive("mock", &[9; 32]).expect("the mock's key"),
        trust: json!({
            "release": machine.measurements(None).to_string(),
            "pccs": vendor.serve(vendors).await?,
            "root": STANDARD.encode(vendor.root()),
        }),
        machine,
        impostor: Machine::running(&Vendor::new(), "mock"),
        on_impostor: AtomicBool::default(),
        seen: Mutex::default(),
        runs: Mutex::default(),
    }));
    axum::serve(listener, service.router()).await
}

impl Service {
    fn router(&self) -> Router {
        Router::new()
            .route("/.well-known/ohttp-gateway", get(keys).post(sealed))
            .route("/mock/trust", get(trust))
            .route("/mock/seen", get(seen))
            .route("/mock/impostor/{on}", post(impostor))
            .with_state(self.clone())
    }

    /// What is served only inside the seal.
    fn inner(&self) -> Router {
        Router::new()
            .route("/v1/aci/attestation", get(attestation))
            .route("/v1/session", get(session))
            .route("/v1/models", get(models))
            .route("/v1/runs", get(active))
            .route("/v1/runs/{run}", put(start).get(run))
            .route("/v1/runs/{run}/events", get(events))
            .route("/v1/runs/{run}/cancel", post(cancel))
            .with_state(self.clone())
    }
}

async fn keys(State(Service(mock)): State<Service>) -> impl IntoResponse {
    ([(header::CONTENT_TYPE, KEYS)], mock.key.key_list())
}

async fn trust(State(Service(mock)): State<Service>) -> Json<Value> {
    Json(mock.trust.clone())
}

async fn seen(State(Service(mock)): State<Service>) -> Json<Vec<(String, bool)>> {
    Json(mock.seen.lock().unwrap().clone())
}

async fn impostor(State(Service(mock)): State<Service>, Path(on): Path<bool>) {
    mock.on_impostor.store(on, Ordering::Relaxed);
}

async fn sealed(State(service): State<Service>, headers: HeaderMap, body: Bytes) -> Response {
    let Ok((plain, sealer)) = open_chunked(service.0.key.server(), &body).await else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let host = headers[header::HOST].to_str().ok();
    let host = normalize_host_domain(host.unwrap_or_default());
    let (inner, _) = inner_request(&plain, host.as_deref()).expect("a well-formed request");
    let credential = inner.headers().contains_key(header::AUTHORIZATION);
    let line = format!("{} {}", inner.method(), inner.uri().path());
    service.0.seen.lock().unwrap().push((line, credential));
    let answer = service.inner().oneshot(inner.map(Body::from));
    let answer = answer.await.expect("infallible");
    let chunks = sealed_chunks(sealer, std::future::ready(answer));
    let kind = [(header::CONTENT_TYPE, CHUNKED_RESPONSE)];
    (kind, Body::from_stream(chunks)).into_response()
}

async fn attestation(
    State(Service(mock)): State<Service>,
    Query(query): Query<HashMap<String, String>>,
) -> Json<Value> {
    let machine = match mock.on_impostor.load(Ordering::Relaxed) {
        true => &mock.impostor,
        false => &mock.machine,
    };
    let keyset = json!({
        "subject": null,
        "not_after": seconds() + 3600,
        "receipt_signing_keys": [],
        "e2ee_public_keys": [{
            "key_id": "mock", "algo": "ohttp-mlkem768-x25519-hkdf-sha256-aes-256-gcm",
            "public_key": hex::encode(mock.key.encoded_config()),
        }],
        "tls_public_keys": [],
    });
    Json(machine.report(&query["nonce"], keyset))
}

type Refusal = (StatusCode, Json<Value>);

fn refuse(status: StatusCode, kind: &str) -> Refusal {
    (
        status,
        Json(json!({ "error": { "kind": kind, "message": "Refused by the mock service." } })),
    )
}

fn signed_in(headers: &HeaderMap) -> Result<(), Refusal> {
    let is = |name: &str, value: &str| headers.get(name).is_some_and(|sent| sent == value);
    if is("authorization", &format!("Bearer {TOKEN}")) && is("x-issuer", "phala") {
        Ok(())
    } else {
        Err(refuse(StatusCode::UNAUTHORIZED, "unauthorized"))
    }
}

async fn session(headers: HeaderMap) -> Result<Json<Value>, Refusal> {
    signed_in(&headers)?;
    Ok(Json(json!({
        "account_id": "01941a00-0000-7000-8000-000000000001",
        "issuer": "phala", "key_version": 0, "stored_bytes": 0, "limits": {},
    })))
}

async fn models(headers: HeaderMap) -> Result<Json<Value>, Refusal> {
    signed_in(&headers)?;
    let model = |id: &str| json!({ "id": id, "object": "model", "context_length": 128_000 });
    Ok(Json(json!({
        "object": "list", "data": [model("mock/short"), model("mock/slow"), model("mock/long")],
    })))
}

/// `mock/short` ends at once, `mock/slow` takes 20 seconds, `mock/long` is about 500 KB.
async fn start(
    State(service): State<Service>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), Refusal> {
    signed_in(&headers)?;
    let (count, pause) = match body["model"].as_str() {
        Some("mock/short") => (5, 1),
        Some("mock/slow") => (100, 200),
        Some("mock/long") => (20_000, 0),
        _ => return Err(refuse(StatusCode::BAD_REQUEST, "modelUnavailable")),
    };
    let mut runs = service.0.runs.lock().unwrap();
    if let Some(run) = runs.get(&id) {
        return Ok((StatusCode::OK, Json(run_json(&id, &run.borrow()))));
    }
    let run = watch::Sender::new(Run {
        words: Vec::new(),
        state: "running",
    });
    let started = run_json(&id, &run.borrow());
    runs.insert(id, run.clone());
    // Nobody has to listen: the run goes on when the phone leaves.
    tokio::spawn(async move {
        for word in 0..count {
            if pause > 0 {
                tokio::time::sleep(Duration::from_millis(pause)).await;
            }
            if run.borrow().state != "running" {
                return;
            }
            run.send_modify(|run| run.words.push(format!("第{word}句 hello world. ")));
        }
        run.send_modify(|run| run.state = "done");
    });
    Ok((StatusCode::CREATED, Json(started)))
}

async fn active(
    State(service): State<Service>,
    headers: HeaderMap,
) -> Result<Json<Value>, Refusal> {
    signed_in(&headers)?;
    let runs = service.0.runs.lock().unwrap();
    let active: Vec<_> = runs
        .iter()
        .map(|(id, run)| (id, run.borrow()))
        .filter(|(_, run)| run.state == "running")
        .map(|(id, run)| run_json(id, &run))
        .collect();
    Ok(Json(json!({ "runs": active })))
}

async fn run(
    State(service): State<Service>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, Refusal> {
    signed_in(&headers)?;
    let runs = service.0.runs.lock().unwrap();
    let run = runs
        .get(&id)
        .ok_or_else(|| refuse(StatusCode::NOT_FOUND, "notFound"))?;
    let run = run.borrow();
    Ok(Json(run_json(&id, &run)))
}

async fn cancel(
    State(service): State<Service>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, Refusal> {
    signed_in(&headers)?;
    let runs = service.0.runs.lock().unwrap();
    let run = runs
        .get(&id)
        .ok_or_else(|| refuse(StatusCode::NOT_FOUND, "notFound"))?;
    run.send_if_modified(|run| {
        let running = run.state == "running";
        if running {
            run.state = "stopped";
        }
        running
    });
    let run = run.borrow();
    Ok(Json(run_json(&id, &run)))
}

/// A snapshot of two or more texts the phone has not seen, then every event.
async fn events(
    State(service): State<Service>,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, usize>>,
    headers: HeaderMap,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, Refusal> {
    signed_in(&headers)?;
    let mut run = service
        .0
        .runs
        .lock()
        .unwrap()
        .get(&id)
        .map(watch::Sender::subscribe)
        .ok_or_else(|| refuse(StatusCode::NOT_FOUND, "notFound"))?;
    let mut after = query.get("after").copied().unwrap_or(0);
    let stream = async_stream::stream! {
        let mut first = true;
        loop {
            let (words, state) = {
                let run = run.borrow_and_update();
                (run.words.clone(), run.state)
            };
            let missed = words.len().saturating_sub(after);
            if first && (missed > 1 || (after == 0 && missed == 1)) {
                after = words.len();
                let parts = json!([{ "type": "text", "text": words.concat() }]);
                yield Ok(event(after, json!({ "type": "snapshot", "parts": parts })));
            }
            first = false;
            while after < words.len() {
                after += 1;
                yield Ok(event(after, json!({ "type": "text", "text": words[after - 1] })));
            }
            if state != "running" {
                yield Ok(event(after + 1, json!({ "type": "end", "state": state })));
                return;
            }
            if run.changed().await.is_err() {
                return;
            }
        }
    };
    Ok(Sse::new(stream).keep_alive(KeepAlive::default()))
}

fn event(cursor: usize, event: Value) -> Event {
    let data = json!({ "cursor": cursor, "at": seconds() * 1000, "event": event });
    Event::default()
        .id(cursor.to_string())
        .data(data.to_string())
}

fn run_json(id: &str, run: &Run) -> Value {
    json!({ "id": id, "instance": "https://mock.invalid", "state": run.state, "started_at": 0 })
}

fn seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("a clock after 1970")
        .as_secs()
}
