//! A sealed service on test hardware that can go wrong on purpose.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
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
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use futures_util::StreamExt;
use serde_json::{json, Value};
use test_hardware::{Machine, Vendor};
use tokio::net::TcpListener;
use tower::ServiceExt;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Fault {
    #[default]
    None,
    /// Another vendor signed the quote.
    Hardware,
    /// The report answers another nonce.
    Nonce,
    /// The keyset has expired.
    Expired,
    /// The keyset expires in two seconds.
    Brief,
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
    /// Takes requests and never answers.
    Silent,
}

struct Inside {
    key: OhttpGatewayKey,
    machine: Machine,
    impostor: Machine,
    fault: Mutex<Fault>,
    seen: Mutex<Vec<String>>,
    /// How large each sealed request was.
    sizes: Mutex<Vec<usize>>,
}

pub struct Service {
    pub origin: String,
    /// Its `measurements.json`.
    pub release: String,
    /// The hardware vendor's address and root certificate.
    pub collateral: String,
    pub root: Vec<u8>,
    inside: Arc<Inside>,
}

pub fn long() -> String {
    (0..50_000).map(|word| format!("word{word} ")).collect()
}

impl Service {
    pub async fn start() -> Self {
        let vendor = Vendor::new();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let collateral = vendor.serve(listener).await.unwrap();
        let machine = Machine::running(&vendor, "service");
        let release = machine.measurements(None).to_string();
        let inside = Arc::new(Inside {
            key: OhttpGatewayKey::derive("test", &[9; 32]).unwrap(),
            machine,
            impostor: Machine::running(&Vendor::new(), "service"),
            fault: Mutex::default(),
            seen: Mutex::default(),
            sizes: Mutex::default(),
        });
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let router = Router::new()
            .route("/.well-known/ohttp-gateway", get(keys).post(sealed))
            .with_state(inside.clone());
        tokio::spawn(async move { axum::serve(listener, router).await });
        Self {
            origin,
            release,
            collateral,
            root: vendor.root().to_vec(),
            inside,
        }
    }

    pub fn set(&self, fault: Fault) {
        *self.inside.fault.lock().unwrap() = fault;
    }

    pub fn sizes(&self) -> Vec<usize> {
        self.inside.sizes.lock().unwrap().clone()
    }

    /// Each opened request, and what signed it in.
    pub fn seen(&self) -> Vec<String> {
        self.inside.seen.lock().unwrap().clone()
    }
}

async fn keys(State(inside): State<Arc<Inside>>) -> impl IntoResponse {
    ([(header::CONTENT_TYPE, KEYS)], inside.key.key_list())
}

/// What is served only inside the seal.
fn inner(inside: Arc<Inside>) -> Router {
    let endless = async || {
        Body::from_stream(async_stream::stream! {
            loop {
                yield Ok::<_, axum::Error>("word ");
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        })
    };
    Router::new()
        .route("/v1/aci/attestation", get(attestation))
        .route("/hello", get(async || "hello"))
        .route("/long", get(async || long()))
        .route("/endless", get(endless))
        // Zeros after the content, for whoever asks for them.
        .route(
            "/blob/{size}",
            get(async |Path(size): Path<String>, headers: HeaderMap| {
                let asked = headers.get("accept-padding").is_some_and(|it| it == "?1");
                let body = format!("{}{}", long(), "\0".repeat(20_000));
                let answer = ([("content-size", size), ("padding", "x".repeat(99))], body);
                asked.then_some(answer).ok_or(StatusCode::NOT_FOUND)
            }),
        )
        .with_state(inside)
}

async fn sealed(State(inside): State<Arc<Inside>>, headers: HeaderMap, body: Bytes) -> Response {
    const KEY_PROBLEM: &str = "https://iana.org/assignments/http-problem-types#ohttp-key";
    inside.sizes.lock().unwrap().push(body.len());
    let fault = *inside.fault.lock().unwrap();
    if fault == Fault::Silent {
        std::future::pending::<()>().await;
    }
    if fault == Fault::KeyRefused {
        return problem(KEY_PROBLEM);
    }
    let Ok((plain, sealer)) = open_chunked(inside.key.server(), &body).await else {
        return problem(KEY_PROBLEM);
    };
    let host = normalize_host_domain(headers[header::HOST].to_str().unwrap());
    let (request, date) = inner_request(&plain, host.as_deref()).expect("a well-formed request");
    let answer = match check_date(date.expect("a date"), fault) {
        Some(refused) => refused,
        None => {
            let sent = |name| Some(request.headers().get(name)?.to_str().unwrap());
            let signed = match (
                sent("x-issuer"),
                sent("authorization"),
                sent("x-access-secret"),
            ) {
                (Some(issuer), Some(token), Some(secret)) => {
                    format!("{issuer} {} {secret}", token.trim_start_matches("Bearer "))
                }
                (None, None, None) => "signed out".to_owned(),
                other => panic!("half signed in: {other:?}"),
            };
            let line = format!("{} {} {signed}", request.method(), request.uri().path());
            inside.seen.lock().unwrap().push(line);
            let request = request.map(Body::from);
            inner(inside).oneshot(request).await.expect("infallible")
        }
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
    let kind = [(header::CONTENT_TYPE, CHUNKED_RESPONSE)];
    (kind, Body::from_stream(chunks)).into_response()
}

fn now() -> u64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    since.unwrap().as_secs()
}

/// The service accepts requests of the last and next 300 seconds.
fn check_date(date: u64, fault: Fault) -> Option<Response> {
    let now = now() + if fault == Fault::Clock { 3600 } else { 0 };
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
    State(inside): State<Arc<Inside>>,
    Query(query): Query<HashMap<String, String>>,
) -> Json<Value> {
    let fault = *inside.fault.lock().unwrap();
    let nonce = match fault {
        Fault::Nonce => &"00".repeat(32),
        _ => &query["nonce"],
    };
    let machine = match fault {
        Fault::Hardware => &inside.impostor,
        _ => &inside.machine,
    };
    let key = match fault {
        Fault::Key => "aa".repeat(64),
        _ => hex::encode(inside.key.encoded_config()),
    };
    let keyset = json!({
        "subject": null,
        "not_after": match fault {
            Fault::Expired => now() - 1,
            Fault::Brief => now() + 2,
            _ => now() + 3600,
        },
        "receipt_signing_keys": [],
        "e2ee_public_keys": [{
            "key_id": "test", "algo": "ohttp-mlkem768-x25519-hkdf-sha256-aes-256-gcm", "public_key": key,
        }],
        "tls_public_keys": [],
    });
    Json(machine.report(nonce, keyset))
}
