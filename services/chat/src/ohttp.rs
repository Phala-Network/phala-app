//! The outside of the service. A network sees sealed requests to one address;
//! path, credential and body are inside (`spec/ohttp-e2ee.md` of the gateway).
//! Only the copies of shared chats are read in the open (`shares.rs`).

use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use aci_ohttp::{
    CHUNKED_REQUEST, CHUNKED_RESPONSE, KEYS, OHTTP_GATEWAY_PATH, OHTTP_REQUEST_HEADER_LEN,
    OhttpGatewayKey, OhttpReplayRecord, OpenError, inner_request, normalize_host_domain,
    open_chunked, replay_id, sealed_chunks,
};
use axum::{
    Json, Router,
    body::{Body, Bytes, HttpBody},
    extract::{Query, State, rejection::QueryRejection},
    http::{HeaderMap, HeaderName, HeaderValue, Method, Request, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use http_body_util::BodyExt;
use serde::Deserialize;
use serde_json::json;
use tokio::sync::Semaphore;
use tokio::time::timeout;
use tower::ServiceExt as _;
use tower_http::cors::CorsLayer;

use crate::allowances::{Budget, Room};
use crate::error::{Error, ErrorKind};
use crate::proof::Proof;
use crate::routes::REQUEST_LIMIT;
use crate::{App, now, routes, shares, sizes};

/// Adds the chunks' framing, the encapsulated key and the inner header section.
const SEALED_LIMIT: usize = REQUEST_LIMIT + REQUEST_LIMIT / 16 + 64 * 1024;
/// How long a request may take to arrive, and how long nothing of it may.
const RECEIVE_TIME: Duration = Duration::from_secs(5 * 60);
const SILENCE: Duration = Duration::from_secs(20);
/// What requests may hold while nobody knows from whom they are.
const UPLOAD_BYTES: usize = 1024 * 1024 * 1024;
/// So much of a request is part of what its connection may hold. Whoever fills
/// the share of uploads keeps only other large ones waiting.
const SMALL: usize = 64 * 1024;
/// A request is held as it came, and once more to be read.
const COPIES: usize = 2;
/// Opening one takes as much again, for a moment.
const OPENED_AT_ONCE: usize = 4;
/// Every member of a request's head or tail is built before anyone is known.
const FIELDS: usize = 100;
const FIELD_BYTES: usize = 64 * 1024;
/// How many seconds a sealed request's `Date` may be off.
const DATE_WINDOW: u64 = 300;

/// Asks whoever carries a message to pass each chunk on at once.
const INCREMENTAL: HeaderName = HeaderName::from_static("incremental");

struct Outside {
    key: OhttpGatewayKey,
    replays: Mutex<OhttpReplayRecord>,
    uploads: Budget,
    opening: Semaphore,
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
    // Clients ask for it sealed too, before they trust the key.
    let attested = Router::new()
        .route("/v1/aci/attestation", get(attestation))
        .with_state(Arc::new(proof));
    let outside = Outside {
        key,
        replays: Mutex::default(),
        uploads: Budget::new(UPLOAD_BYTES),
        opening: Semaphore::new(OPENED_AT_ONCE),
        instances,
        app: app.clone(),
        api: routes::router(app.clone()).merge(attested.clone()),
    };
    let shared = app.share_page.clone().map(|page| shares::router(app, page));
    Router::new()
        .route(OHTTP_GATEWAY_PATH, get(key_list).post(sealed_request))
        .route("/v1/instances", get(instance_list))
        .with_state(Arc::new(outside))
        .merge(attested)
        .layer(
            CorsLayer::new()
                .allow_origin(origins)
                .allow_methods([Method::GET, Method::POST])
                .allow_headers([header::CONTENT_TYPE, INCREMENTAL])
                .max_age(Duration::from_secs(24 * 60 * 60)),
        )
        .merge(shared.unwrap_or_default())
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
    State(proof): State<Arc<Proof>>,
    query: Result<Query<AttestationQuery>, QueryRejection>,
) -> Response {
    let Ok(Query(AttestationQuery { nonce })) = query else {
        return Error::from(ErrorKind::InvalidRequest).into_response();
    };
    match proof.report(&nonce).await {
        Ok(report) => Json(report).into_response(),
        Err(error) => error.into_response(),
    }
}

async fn instance_list(State(outside): State<Arc<Outside>>) -> Response {
    let accepting = |url: &String| *url != outside.app.instance || outside.app.is_open();
    let instances: Vec<_> = outside
        .instances
        .iter()
        .map(|url| json!({ "url": url, "accepting": accepting(url) }))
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
    let (sealed, room) = match receive(body, &outside.uploads).await {
        Ok(received) => received,
        Err(refusal) => return refusal,
    };
    if sealed.get(..OHTTP_REQUEST_HEADER_LEN) != Some(&outside.key.request_header()[..]) {
        return key_problem();
    }
    let host = headers
        .get(header::HOST)
        .and_then(|host| host.to_str().ok())
        .and_then(normalize_host_domain);
    let opening = if sealed.len() > SMALL {
        outside.opening.acquire().await.ok()
    } else {
        None
    };
    let (plain, sealer) = match open_chunked(outside.key.server(), &sealed).await {
        Ok(opened) => opened,
        Err(OpenError::Key) => return key_problem(),
        Err(OpenError::Response) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    let replay = replay_id(&sealed);
    drop(sealed);
    let request = has_few_fields(&plain)
        .then(|| inner_request(&plain, host.as_deref()).ok())
        .flatten();
    drop((plain, opening));
    // A task of its own: what a client sent is carried out even if it leaves
    // before the answer. An answer nobody reads is dropped.
    let serving = tokio::spawn(async move {
        let _room = room;
        outside.serve(request, replay).await
    });
    let response = async move {
        let response = serving
            .await
            .unwrap_or_else(|_| Error::from(ErrorKind::Service).into_response());
        // What the API answers has its content filled and counted already.
        sizes::fill_head(sizes::fill_content(response).await)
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
async fn receive(mut body: Body, uploads: &Budget) -> Result<(Bytes, Room), Response> {
    let too_large = || StatusCode::PAYLOAD_TOO_LARGE.into_response();
    let too_slow = |_| StatusCode::REQUEST_TIMEOUT.into_response();
    if body.size_hint().lower() > SEALED_LIMIT as u64 {
        return Err(too_large());
    }
    let full = || {
        let error = Error::from(ErrorKind::Service).retry_after(5);
        error.into_response()
    };
    let mut room = uploads.take(0).ok_or_else(full)?;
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
                let more = room.missing(COPIES * wanted.saturating_sub(SMALL));
                room.grow(uploads.take(more).ok_or_else(full)?);
                bytes.reserve_exact(wanted - bytes.len());
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(())
    };
    timeout(RECEIVE_TIME, reading).await.map_err(too_slow)??;
    Ok((bytes.into(), room))
}

/// The request inside a sealed one, and its date in Unix seconds.
type Opened = (Request<Bytes>, Option<u64>);

impl Outside {
    /// Serves an opened request once. What this returns is sealed.
    async fn serve(&self, request: Option<Opened>, replay: [u8; 32]) -> Response {
        let Some((request, date)) = request else {
            return Error::from(ErrorKind::InvalidRequest).into_response();
        };
        let now = now();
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

/// Whether a Binary HTTP request (RFC 9292) has no more fields than it may. They
/// are counted without building them.
fn has_few_fields(plain: &[u8]) -> bool {
    let mut rest = Message(plain);
    let known_length = match rest.number() {
        Some(0) => true,
        Some(2) => false,
        // A response, or nothing that could be told.
        _ => return false,
    };
    let mut counted = (0, 0);
    let mut walk = || {
        for _control in ["method", "scheme", "authority", "path"] {
            rest.text()?;
        }
        rest.fields(known_length, &mut counted)?;
        if known_length {
            rest.text()?;
        } else {
            while !rest.text()?.is_empty() {}
        }
        rest.fields(known_length, &mut counted)
    };
    // It may end early.
    let _ = walk();
    counted.0 <= FIELDS && counted.1 <= FIELD_BYTES
}

/// What is not read yet of a Binary HTTP message.
struct Message<'a>(&'a [u8]);

impl<'a> Message<'a> {
    /// A QUIC variable-length integer (RFC 9000 §16).
    fn number(&mut self) -> Option<usize> {
        let first = *self.0.first()?;
        let (number, rest) = self.0.split_at_checked(1 << (first >> 6))?;
        self.0 = rest;
        let start = usize::from(first & 0x3f);
        let number = number[1..].iter();
        Some(number.fold(start, |number, byte| number << 8 | usize::from(*byte)))
    }

    fn text(&mut self) -> Option<&'a [u8]> {
        let length = self.number()?;
        let (text, rest) = self.0.split_at_checked(length)?;
        self.0 = rest;
        Some(text)
    }

    /// Passes a section of fields, and adds up how many they are and their size.
    fn fields(&mut self, known_length: bool, counted: &mut (usize, usize)) -> Option<()> {
        let mut section = if known_length {
            Message(self.text()?)
        } else {
            Message(self.0)
        };
        while !section.0.is_empty() {
            let before = section.0.len();
            let name = section.text()?;
            if !known_length && name.is_empty() {
                break;
            }
            // Counted first, so that a field that breaks off counts too.
            counted.0 += 1;
            section.text()?;
            counted.1 += before - section.0.len();
        }
        if !known_length {
            self.0 = section.0;
        }
        Some(())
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
        let uploads = Budget::new(8 * MIB);
        let status = async |chunks| {
            let refused = receive(body(chunks), &uploads).await.err().unwrap();
            refused.status()
        };
        // Together they would need more than there is; one gets through to its end.
        let (first, second) = tokio::join!(status(3), status(3));
        let mut both = [first.as_u16(), second.as_u16()];
        both.sort_unstable();
        assert_eq!(both, [408, 503]);
        // Slow uploads take all there is, and nothing of the others is left. Small
        // requests go on.
        let slow = uploads.take(8 * MIB).unwrap();
        assert_eq!(status(1).await, 503);
        assert!(receive(Body::from(vec![1; SMALL]), &uploads).await.is_ok());
        // Pieces of any size cost what they hold.
        let bytes = stream::iter(vec![Ok::<_, Infallible>(Bytes::from_static(b"1")); 10_000]);
        assert!(receive(Body::from_stream(bytes), &uploads).await.is_ok());
        drop(slow);
        let whole = Body::from(vec![1; MIB]);
        let (bytes, room) = receive(whole, &uploads).await.unwrap();
        assert_eq!(bytes.len(), MIB);
        assert!(uploads.take(7 * MIB).is_none());
        drop(room);
        assert!(uploads.take(8 * MIB).is_some());
    }

    #[tokio::test]
    async fn a_request_that_says_it_is_too_large_is_not_read() {
        let refused = receive(Body::from(vec![0; SEALED_LIMIT + 1]), &Budget::new(MIB)).await;
        assert_eq!(refused.err().unwrap().status(), 413);
    }

    #[test]
    fn a_request_has_few_fields_before_and_after_its_content() {
        use bhttp::{Message, Mode};
        for mode in [Mode::KnownLength, Mode::IndeterminateLength] {
            let few = |header: usize, trailer: usize, size: usize| {
                let parts =
                    ["POST", "https", "chat", "/v1/runs"].map(|part| part.as_bytes().to_vec());
                let [method, scheme, authority, path] = parts;
                let mut message = Message::request(method, scheme, authority, path);
                for _ in 0..header {
                    message.put_header("x", vec![b'1'; size]);
                }
                message.write_content(vec![0; 100_000]);
                for _ in 0..trailer {
                    message.put_trailer("x", "1");
                }
                let mut bytes = Vec::new();
                message.write_bhttp(mode, &mut bytes).unwrap();
                let whole = has_few_fields(&bytes);
                // One that breaks off is counted as far as it goes.
                bytes.truncate(bytes.len() - 2);
                (whole, has_few_fields(&bytes))
            };
            assert!(few(FIELDS, 0, 1).0);
            assert_eq!(few(FIELDS / 2, FIELDS / 2, 1), (true, true));
            assert_eq!(few(FIELDS + 1, 0, 1), (false, false));
            assert!(!few(0, FIELDS + 2, 1).0);
            assert!(!few(FIELDS, 1, 1).0);
            assert_eq!(few(2, 0, FIELD_BYTES / 2), (false, false));
        }
        // Of a response the parser would build every field before it is refused.
        for framing in [1, 3, 4] {
            assert!(!has_few_fields(&[framing, 0]));
        }
        assert!(!has_few_fields(b""));
    }
}
