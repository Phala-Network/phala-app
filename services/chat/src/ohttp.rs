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
    body::{Body, Bytes, HttpBody},
    extract::{Query, State, rejection::QueryRejection},
    http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use http_body_util::BodyExt;
use serde::Deserialize;
use serde_json::json;
use tokio::time::timeout;
use tower::ServiceExt as _;
use tower_http::cors::CorsLayer;

use crate::error::{Error, ErrorKind};
use crate::proof::Proof;
use crate::registry::{Registry, Room};
use crate::routes::REQUEST_LIMIT;
use crate::{App, routes};

/// Adds the chunks' framing, the encapsulated key and the inner header section.
const SEALED_LIMIT: usize = REQUEST_LIMIT + REQUEST_LIMIT / 16 + 64 * 1024;
/// How long a request may take to arrive, and how long nothing of it may.
const RECEIVE_TIME: Duration = Duration::from_secs(5 * 60);
const SILENCE: Duration = Duration::from_secs(20);
/// So much of each request does not count as an upload. Whoever fills the share of
/// uploads keeps only other large ones waiting.
const SMALL: usize = 64 * 1024;
/// A request is held sealed and open, and its body once more to be read.
const COPIES: usize = 2;
/// How many seconds a sealed request's `Date` may be off.
const DATE_WINDOW: u64 = 300;

/// Asks whoever carries a message to pass each chunk on at once.
const INCREMENTAL: HeaderName = HeaderName::from_static("incremental");

struct Outside {
    key: OhttpGatewayKey,
    replays: Mutex<OhttpReplayRecord>,
    proof: Proof,
    instances: Vec<String>,
    app: App,
    /// Serves what was opened. Nothing else reaches it.
    api: Router,
}

pub fn router(
    key: OhttpGatewayKey,
    proof: Proof,
    instances: Vec<String>,
    app: App,
    origins: Vec<HeaderValue>,
) -> Router {
    let outside = Outside {
        key,
        replays: Mutex::default(),
        proof,
        instances,
        api: routes::router(app.clone()),
        app,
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
                .allow_headers([header::CONTENT_TYPE, INCREMENTAL])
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
    let (sealed, room) = match receive(body, &outside.app.registry).await {
        Ok(received) => received,
        Err(refusal) => return refusal,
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
    drop(sealed);
    let host = headers
        .get(header::HOST)
        .and_then(|host| host.to_str().ok())
        .and_then(normalize_host_domain);
    // A task of its own: what a client sent is carried out even if it leaves
    // before the answer. An answer nobody reads is dropped.
    let serving = tokio::spawn(async move {
        let _room = room;
        outside.serve(host.as_deref(), &plain, replay).await
    });
    let response = async move {
        serving
            .await
            .unwrap_or_else(|_| Error::from(ErrorKind::Service).into_response())
    };
    (
        [
            (header::CONTENT_TYPE, CHUNKED_RESPONSE),
            (INCREMENTAL, "?1"),
            // The same, for nginx.
            (HeaderName::from_static("x-accel-buffering"), "no"),
        ],
        Body::from_stream(sealed_chunks(sealer, response)),
    )
        .into_response()
}

/// Reads a sealed request. Nobody knows yet who sent it, so it takes memory only
/// for what has arrived, and gives up on who is slow.
async fn receive(mut body: Body, registry: &Registry) -> Result<(Bytes, Room), Response> {
    let too_large = || StatusCode::PAYLOAD_TOO_LARGE.into_response();
    let too_slow = |_| StatusCode::REQUEST_TIMEOUT.into_response();
    if body.size_hint().lower() > SEALED_LIMIT as u64 {
        return Err(too_large());
    }
    let refused = |error: Error| error.into_response();
    let mut small = registry.room(0).map_err(refused)?;
    let mut large = registry.upload(0).map_err(refused)?;
    let mut bytes = Vec::new();
    let reading = async {
        while let Some(frame) = timeout(SILENCE, body.frame()).await.map_err(too_slow)? {
            let frame = frame.map_err(|_| StatusCode::BAD_REQUEST.into_response())?;
            let Ok(chunk) = frame.into_data() else {
                continue;
            };
            let length = bytes.len() + chunk.len();
            if length > SEALED_LIMIT {
                return Err(too_large());
            }
            if length > bytes.capacity() {
                let wanted = length.next_power_of_two().min(SEALED_LIMIT);
                let more = small.missing(wanted.min(SMALL));
                small.grow(registry.room(more).map_err(refused)?);
                let more = large.missing(wanted.saturating_sub(SMALL));
                large.grow(registry.upload(more).map_err(refused)?);
                bytes.reserve_exact(wanted - bytes.len());
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(())
    };
    timeout(RECEIVE_TIME, reading).await.map_err(too_slow)??;
    let room = registry.room(COPIES * bytes.capacity()).map_err(refused)?;
    Ok((bytes.into(), room))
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

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::{StreamExt, stream};
    use std::convert::Infallible;

    const MIB: usize = 1024 * 1024;

    fn body(chunks: usize) -> Body {
        let chunk = Ok::<_, Infallible>(Bytes::from(vec![0; MIB]));
        // Then nothing more comes, and no end.
        Body::from_stream(stream::iter(vec![chunk; chunks]).chain(stream::pending()))
    }

    #[tokio::test(start_paused = true)]
    async fn requests_of_strangers_take_a_bounded_share_for_a_bounded_time() {
        let registry = Registry::with_memory(8 * MIB, 4 * MIB);
        let status = async |chunks| {
            let refused = receive(body(chunks), &registry).await.err().unwrap();
            refused.status()
        };
        // Together they would need more than there is; one gets through to its end.
        let (first, second) = tokio::join!(status(3), status(3));
        let mut both = [first.as_u16(), second.as_u16()];
        both.sort_unstable();
        assert_eq!(both, [408, 503]);
        // Nothing of either is left.
        assert!(registry.room(8 * MIB).is_ok());
        assert!(registry.upload(4 * MIB).is_ok());
        // Slow uploads take all there is for them. Runs and small requests go on.
        let uploads = registry.upload(4 * MIB).unwrap();
        assert_eq!(status(1).await, 503);
        assert!(registry.room(7 * MIB).is_ok());
        assert!(receive(Body::from(vec![1; SMALL]), &registry).await.is_ok());
        drop(uploads);
        // Pieces of any size cost what they hold.
        let small = Registry::with_memory(2 * COPIES * SMALL, 0);
        let bytes = stream::iter(vec![Ok::<_, Infallible>(Bytes::from_static(b"1")); 10_000]);
        assert!(receive(Body::from_stream(bytes), &small).await.is_ok());
        let whole = Body::from(vec![1; MIB]);
        let (bytes, room) = receive(whole, &registry).await.unwrap();
        assert_eq!(bytes.len(), MIB);
        assert!(registry.room(7 * MIB).is_err());
        drop(room);
        assert!(registry.room(8 * MIB).is_ok());
    }

    #[tokio::test]
    async fn a_request_that_says_it_is_too_large_is_not_read() {
        let registry = Registry::with_memory(8 * MIB, 0);
        let refused = receive(Body::from(vec![0; SEALED_LIMIT + 1]), &registry).await;
        assert_eq!(refused.err().unwrap().status(), 413);
    }
}
