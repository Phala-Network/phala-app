//! A stand-in for the chat service: the part of `services/chat/openapi.yaml`
//! the phone's channel needs, behind the same seal, with runs that go on when
//! the phone leaves. Its hardware is a test key and its replies are samples.

use std::{
    collections::HashMap,
    convert::Infallible,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use aci_ohttp::{
    inner_request, normalize_host_domain, open_chunked, sealed_chunks, OhttpGatewayKey,
    CHUNKED_RESPONSE, KEYS,
};
use aci_protocol::identity;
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
use ed25519_dalek::{Signer, SigningKey};
use futures_util::{Stream, StreamExt};
use phone_host::attest::mock::{hardware, KEY_ALGO};
use serde_json::{json, Value};
use tokio::sync::watch;
use tower::ServiceExt;

pub const TOKEN: &str = "mock-token";

/// What the service does wrong on purpose.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Fault {
    #[default]
    None,
    /// The report is signed by other hardware.
    Hardware,
    /// The report answers another nonce.
    Nonce,
    /// The report lists another sealing key.
    Key,
    /// Every sealed request is answered with the `ohttp-key` problem.
    KeyRefused,
    /// The service's clock is an hour ahead.
    Clock,
    /// Answers end without their final chunk.
    Cut,
    /// A byte of each answer is changed on the way.
    Tampered,
}

#[derive(Default)]
struct Run {
    words: Vec<String>,
    state: &'static str,
}

struct Mock {
    key: OhttpGatewayKey,
    fault: Mutex<Fault>,
    /// Each opened request: its method, path, and whether it carried a credential.
    seen: Mutex<Vec<(String, bool)>>,
    runs: Mutex<HashMap<String, watch::Sender<Run>>>,
}

#[derive(Clone)]
pub struct Service(Arc<Mock>);

impl Service {
    pub fn new() -> Self {
        Self(Arc::new(Mock {
            key: OhttpGatewayKey::derive("mock", &[9; 32]).expect("the mock's key"),
            fault: Mutex::default(),
            seen: Mutex::default(),
            runs: Mutex::default(),
        }))
    }

    pub fn set_fault(&self, fault: Fault) {
        *self.0.fault.lock().unwrap() = fault;
    }

    fn fault(&self) -> Fault {
        *self.0.fault.lock().unwrap()
    }

    pub fn seen(&self) -> Vec<(String, bool)> {
        self.0.seen.lock().unwrap().clone()
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/.well-known/ohttp-gateway", get(keys).post(sealed))
            .route("/mock/seen", get(seen))
            .route("/mock/fault/{fault}", post(set_fault))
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

async fn seen(State(service): State<Service>) -> Json<Vec<(String, bool)>> {
    Json(service.seen())
}

async fn set_fault(State(service): State<Service>, Path(fault): Path<String>) -> StatusCode {
    service.set_fault(match fault.as_str() {
        "none" => Fault::None,
        "hardware" => Fault::Hardware,
        "nonce" => Fault::Nonce,
        "key" => Fault::Key,
        "cut" => Fault::Cut,
        _ => return StatusCode::NOT_FOUND,
    });
    StatusCode::NO_CONTENT
}

async fn sealed(State(service): State<Service>, headers: HeaderMap, body: Bytes) -> Response {
    const KEY_PROBLEM: &str = "https://iana.org/assignments/http-problem-types#ohttp-key";
    let fault = service.fault();
    if fault == Fault::KeyRefused {
        return problem(KEY_PROBLEM);
    }
    let Ok((plain, sealer)) = open_chunked(service.0.key.server(), &body).await else {
        return problem(KEY_PROBLEM);
    };
    let host = headers[header::HOST].to_str().ok();
    let (inner, date) = inner_request(
        &plain,
        normalize_host_domain(host.unwrap_or_default()).as_deref(),
    )
    .expect("a well-formed request");
    let answer = if let Some(refused) = check_date(date.expect("a date"), fault) {
        refused
    } else {
        let credential = inner.headers().contains_key(header::AUTHORIZATION);
        let line = format!("{} {}", inner.method(), inner.uri().path());
        service.0.seen.lock().unwrap().push((line, credential));
        let inner = inner.map(Body::from);
        service.inner().oneshot(inner).await.expect("infallible")
    };
    let answer = answer.map(|body| {
        let cut =
            futures_util::stream::iter((fault == Fault::Cut).then_some(())).then(|()| async {
                tokio::time::sleep(Duration::from_millis(100)).await;
                Err(axum::Error::new("cut on purpose"))
            });
        Body::from_stream(body.into_data_stream().chain(cut))
    });
    let mut sent = 0;
    let chunks = sealed_chunks(sealer, std::future::ready(answer)).map(move |chunk| {
        chunk.map(|chunk| {
            let mut chunk = chunk.to_vec();
            // After the nonce and the first length, so inside sealed bytes.
            if fault == Fault::Tampered && sent <= 60 && 60 < sent + chunk.len() {
                chunk[60 - sent] ^= 1;
            }
            sent += chunk.len();
            Bytes::from(chunk)
        })
    });
    (
        [(header::CONTENT_TYPE, CHUNKED_RESPONSE)],
        Body::from_stream(chunks),
    )
        .into_response()
}

/// The service accepts requests of the last and next 300 seconds.
fn check_date(date: u64, fault: Fault) -> Option<Response> {
    let now = seconds() + if fault == Fault::Clock { 3600 } else { 0 };
    (now.abs_diff(date) > 300).then(|| {
        let mut response = problem("https://iana.org/assignments/http-problem-types#date");
        let now = httpdate::fmt_http_date(UNIX_EPOCH + Duration::from_secs(now));
        let now = now.parse().expect("a date");
        response.headers_mut().insert(header::DATE, now);
        response
    })
}

fn problem(kind: &str) -> Response {
    (
        StatusCode::BAD_REQUEST,
        [(header::CONTENT_TYPE, "application/problem+json")],
        json!({ "type": kind }).to_string(),
    )
        .into_response()
}

async fn attestation(
    State(service): State<Service>,
    Query(query): Query<HashMap<String, String>>,
) -> Json<Value> {
    let fault = service.fault();
    let nonce = match fault {
        Fault::Nonce => "00".repeat(32),
        _ => query["nonce"].clone(),
    };
    let key = match fault {
        Fault::Key => "aa".repeat(64),
        _ => hex::encode(service.0.key.encoded_config()),
    };
    let keyset = json!({
        "subject": null,
        "not_after": seconds() + 3600,
        "receipt_signing_keys": [],
        "e2ee_public_keys": [{ "key_id": "mock", "algo": KEY_ALGO, "public_key": key }],
        "tls_public_keys": [],
    });
    let digest = identity::workload_keyset_digest(&keyset).expect("a keyset");
    let statement = identity::attestation_statement(&digest, Some(&nonce)).expect("a nonce");
    let report_data = identity::report_data(&statement);
    let signer = match fault {
        Fault::Hardware => SigningKey::from_bytes(&[1; 32]),
        _ => hardware(),
    };
    Json(json!({
        "api_version": "aci/1",
        "workload_keyset_digest": digest,
        "attestation": {
            "tee_type": "mock",
            "workload_keyset": keyset,
            "report_data": hex::encode(report_data),
            "source_provenance": {},
            "evidence": { "mock_signature": hex::encode(signer.sign(&report_data).to_bytes()) },
        },
        "service_capabilities": {
            "supported_e2ee_versions": ["3"],
            "supported_multipart_constraint_endpoints": [],
            "serving": "aggregator",
        },
    }))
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
