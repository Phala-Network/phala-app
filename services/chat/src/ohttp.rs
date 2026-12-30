//! The outside of the service. A network sees sealed requests to one address;
//! path, credential and body are inside (`spec/ohttp-e2ee.md` of the gateway).

use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aci_ohttp::{
    CHUNKED_REQUEST, CHUNKED_RESPONSE, KEYS, OHTTP_GATEWAY_PATH, OHTTP_REQUEST_HEADER_LEN,
    OhttpGatewayKey, OhttpReplayRecord, OpenError, inner_request, normalize_host_domain,
    open_chunked, replay_id, sealed_chunks,
};
use axum::{
    Json, Router,
    body::{Body, Bytes},
    extract::{Query, State, rejection::QueryRejection},
    http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use http_body_util::{BodyExt, LengthLimitError, Limited};
use serde::Deserialize;
use serde_json::json;
use tower::ServiceExt as _;
use tower_http::cors::CorsLayer;

use crate::error::{Error, ErrorKind};
use crate::proof::Proof;
use crate::routes::REQUEST_LIMIT;

/// Adds the chunks' framing, the encapsulated key and the inner header section.
const SEALED_LIMIT: usize = REQUEST_LIMIT + REQUEST_LIMIT / 16 + 64 * 1024;
/// How many seconds a sealed request's `Date` may be off.
const DATE_WINDOW: u64 = 300;

struct Outside {
    key: OhttpGatewayKey,
    replays: Mutex<OhttpReplayRecord>,
    proof: Proof,
    instances: Vec<String>,
    /// Serves what was opened. Nothing else reaches it.
    api: Router,
}

pub fn router(
    key: OhttpGatewayKey,
    proof: Proof,
    instances: Vec<String>,
    api: Router,
    origins: Vec<HeaderValue>,
) -> Router {
    let outside = Outside {
        key,
        replays: Mutex::default(),
        proof,
        instances,
        api,
    };
    Router::new()
        .route(OHTTP_GATEWAY_PATH, get(key_list).post(sealed_request))
        .route("/v1/aci/attestation", get(attestation))
        .route("/v1/instances", get(instance_list))
        .with_state(Arc::new(outside))
        .layer(
            CorsLayer::new()
                .allow_origin(origins)
                .allow_methods([Method::GET, Method::POST])
                .allow_headers([header::CONTENT_TYPE])
                .max_age(Duration::from_secs(24 * 60 * 60)),
        )
}

async fn key_list(State(outside): State<Arc<Outside>>) -> Response {
    ([(header::CONTENT_TYPE, KEYS)], outside.key.key_list()).into_response()
}

#[derive(Deserialize)]
struct AttestationQuery {
    nonce: String,
}

/// The proof that the key in the list is held by this machine.
async fn attestation(
    State(outside): State<Arc<Outside>>,
    query: Result<Query<AttestationQuery>, QueryRejection>,
) -> Response {
    let Ok(Query(AttestationQuery { nonce })) = query else {
        return Error::from(ErrorKind::InvalidRequest).into_response();
    };
    match outside.proof.report(&nonce).await {
        Ok(report) => Json(report).into_response(),
        Err(error) => error.into_response(),
    }
}

async fn instance_list(State(outside): State<Arc<Outside>>) -> Response {
    let instances: Vec<_> = outside
        .instances
        .iter()
        .map(|url| json!({ "url": url, "accepting": true }))
        .collect();
    Json(json!({ "instances": instances })).into_response()
}

async fn sealed_request(
    State(outside): State<Arc<Outside>>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if headers.get(header::CONTENT_TYPE).map(HeaderValue::as_bytes)
        != Some(CHUNKED_REQUEST.as_bytes())
    {
        return StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response();
    }
    let sealed = match Limited::new(body, SEALED_LIMIT).collect().await {
        Ok(body) => body.to_bytes(),
        Err(error) if error.is::<LengthLimitError>() => {
            return StatusCode::PAYLOAD_TOO_LARGE.into_response();
        }
        Err(_) => return StatusCode::BAD_REQUEST.into_response(),
    };
    if sealed.get(..OHTTP_REQUEST_HEADER_LEN) != Some(&outside.key.request_header()[..]) {
        return key_problem();
    }
    let (plain, sealer) = match open_chunked(outside.key.server(), &sealed).await {
        Ok(opened) => opened,
        Err(OpenError::Key) => return key_problem(),
        Err(OpenError::Response) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    let replay = replay_id(&sealed);
    let host = headers
        .get(header::HOST)
        .and_then(|host| host.to_str().ok())
        .and_then(normalize_host_domain);
    // A task of its own: what a client sent is carried out even if it leaves
    // before the answer. An answer nobody reads is dropped.
    let serving = tokio::spawn(async move { outside.serve(host.as_deref(), &plain, replay).await });
    let response = async move {
        serving
            .await
            .unwrap_or_else(|_| Error::from(ErrorKind::Service).into_response())
    };
    (
        [
            (header::CONTENT_TYPE, CHUNKED_RESPONSE),
            // Both ask proxies to pass each chunk on at once.
            (HeaderName::from_static("incremental"), "?1"),
            (HeaderName::from_static("x-accel-buffering"), "no"),
        ],
        Body::from_stream(sealed_chunks(sealer, response)),
    )
        .into_response()
}

impl Outside {
    /// Serves an opened request once. What this returns is sealed.
    async fn serve(&self, host: Option<&str>, plain: &[u8], replay: [u8; 32]) -> Response {
        let Ok((request, date)) = inner_request(plain, host) else {
            return Error::from(ErrorKind::InvalidRequest).into_response();
        };
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        let Some(date) = date.filter(|date| date.abs_diff(now) <= DATE_WINDOW) else {
            let mut refusal = problem("date", "date not accepted");
            let date = httpdate::fmt_http_date(SystemTime::now());
            if let Ok(date) = HeaderValue::from_str(&date) {
                refusal.headers_mut().insert(header::DATE, date);
            }
            return refusal;
        };
        // One second more than the window, for rounding.
        let claimed = self
            .replays
            .lock()
            .expect("the replay lock is never poisoned")
            .claim(replay, date + DATE_WINDOW + 1, now);
        if !claimed {
            return Error::from(ErrorKind::Conflict).into_response();
        }
        match self.api.clone().oneshot(request.map(Body::from)).await {
            Ok(response) => response,
            Err(never) => match never {},
        }
    }
}

/// The request is not sealed to this instance's current key.
fn key_problem() -> Response {
    problem("ohttp-key", "key not accepted")
}

fn problem(kind: &str, title: &str) -> Response {
    let body: Bytes = json!({
        "type": format!("https://iana.org/assignments/http-problem-types#{kind}"),
        "title": title,
    })
    .to_string()
    .into();
    (
        StatusCode::BAD_REQUEST,
        [(header::CONTENT_TYPE, "application/problem+json")],
        body,
    )
        .into_response()
}
