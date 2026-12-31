//! Sizes that say little. Whoever carries a sealed answer sees how long each of
//! its parts is, so the parts are filled up to a few sizes (`SPEC.md` §2).

use axum::{
    body::{Bytes, HttpBody},
    http::{HeaderMap, HeaderName, HeaderValue, header},
    response::Response,
};
use http_body_util::BodyExt;

const SMALLEST: usize = 4096;
/// Up to this the sizes double. Above, they are at most 3.2% apart.
const DOUBLING: usize = 64 * 1024;
/// Status and fields of an answer take a multiple of this.
const HEAD: usize = 256;
/// What a piece of a run's events takes. A larger one takes its `bucket`.
const EVENTS: [usize; 2] = [1024, 2048];
/// What sealing adds to a part: its length before, its tag after, and, for
/// content, the length inside.
const CHUNK: usize = 2 + 16;
const LENGTH: usize = 2;

const PADDING: HeaderName = HeaderName::from_static("padding");

/// The size that something of this length is filled up to, the same in every
/// client (`fixtures/sizes.json`). Large ones are Padmé's
/// (<https://petsymposium.org/popets/2019/popets-2019-0056.php>).
pub fn bucket(length: usize) -> usize {
    if length <= DOUBLING {
        return length.max(SMALLEST).next_power_of_two();
    }
    let exponent = length.ilog2();
    length.next_multiple_of(1 << (exponent - exponent.ilog2() - 1))
}

/// Adds spaces to JSON, which may end with any number of them. In its one piece,
/// as each piece of content shows its length.
pub async fn fill_content(response: Response) -> Response {
    let json = response
        .headers()
        .get(header::CONTENT_TYPE)
        .is_some_and(|content_type| content_type.as_bytes().ends_with(b"json"));
    let Some(size) = response.body().size_hint().exact().filter(|_| json) else {
        return response;
    };
    let filled = bucket(size as usize);
    if filled == size as usize {
        return response;
    }
    let (mut parts, body) = response.into_parts();
    let content = body.collect().await;
    let content = content.expect("a body of known size is in memory");
    let mut content = Vec::from(content.to_bytes());
    content.resize(filled, b' ');
    parts.headers.remove(header::CONTENT_LENGTH);
    Response::from_parts(parts, content.into())
}

/// Adds a field to an answer that is ready to be sealed. One without content
/// takes as much in all as a small one with content.
pub fn fill_head(mut response: Response) -> Response {
    let empty = response.body().size_hint().exact() == Some(0);
    let more = if empty { LENGTH + SMALLEST + CHUNK } else { 0 };
    let taken = head_length(response.headers()) + 1 + PADDING.as_str().len();
    // The value's own length takes one byte up to 63, then two.
    let value = match (taken + 1).next_multiple_of(HEAD) + more - taken {
        left @ ..=64 => left - 1,
        // Nothing fits exactly, so it is one step more.
        65 => 65 + HEAD - 2,
        left => left - 2,
    };
    if let Ok(value) = HeaderValue::from_str(&"0".repeat(value)) {
        response.headers_mut().insert(PADDING, value);
    }
    response
}

/// The start of a Binary HTTP response of unknown length (RFC 9292 §3.2): its
/// kind, the status, the fields and their end.
fn head_length(fields: &HeaderMap) -> usize {
    let text = |length: usize| length + if length < 64 { 1 } else { 2 };
    let fields = fields.iter();
    let fields = fields.map(|(name, value)| text(name.as_str().len()) + text(value.len()));
    1 + 2 + fields.sum::<usize>() + 1
}

/// Adds a comment to some server-sent events, or to none.
pub fn fill_events(mut events: Vec<u8>) -> Bytes {
    let least = events.len() + b":\n\n".len();
    let filled = EVENTS.into_iter().find(|size| least <= *size);
    let filled = filled.unwrap_or_else(|| bucket(least));
    events.push(b':');
    events.resize(filled - 2, b' ');
    events.extend(b"\n\n");
    events.into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Json, http::StatusCode, response::IntoResponse};
    use serde_json::{Value, json};

    #[test]
    fn every_length_has_the_size_that_clients_expect() {
        let sizes: Vec<Value> =
            serde_json::from_str(include_str!("../fixtures/sizes.json")).unwrap();
        for size in sizes {
            let length = size["length"].as_u64().unwrap() as usize;
            assert_eq!(bucket(length) as u64, size["padded"], "{length}");
            assert_eq!(bucket(bucket(length)), bucket(length));
        }
    }

    #[tokio::test]
    async fn an_answer_with_any_fields_and_content_takes_the_same() {
        // What the head and the content take, sealed.
        async fn sealed(response: Response) -> (usize, usize) {
            let response = fill_head(fill_content(response).await);
            let head = head_length(response.headers());
            let content = response.into_body().collect().await.unwrap().to_bytes();
            match content.len() {
                0 => (head + CHUNK, 0),
                size => (head + CHUNK, LENGTH + size + CHUNK),
            }
        }
        for length in 0..600 {
            let field = [("x-some", "x".repeat(length))];
            let (head, content) =
                sealed((field.clone(), Json(json!({"a": length}))).into_response()).await;
            assert_eq!((head - CHUNK) % HEAD, 0, "{length}");
            assert_eq!(content, LENGTH + SMALLEST + CHUNK);
            assert!(head - CHUNK <= length + 2 * HEAD);
            // 204, whose head has no content type.
            let (head, _) = sealed((StatusCode::NO_CONTENT, field).into_response()).await;
            assert_eq!((head - content - CHUNK) % HEAD, 0, "{length}");
        }
        let error = StatusCode::NOT_FOUND.into_response();
        let (empty, _) = sealed(error).await;
        let (head, content) = sealed(Json(json!({"text": "a".repeat(4000)})).into_response()).await;
        assert_eq!(empty, head + content);
    }

    #[tokio::test]
    async fn only_json_is_filled_and_still_reads_as_before() {
        let text = "a".repeat(5000);
        let filled = fill_content(Json(json!(text)).into_response()).await;
        let content = filled.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(content.len(), 8192);
        assert_eq!(serde_json::from_slice::<Value>(&content).unwrap(), text);
        let other = fill_content(text.clone().into_response()).await;
        assert_eq!(other.into_body().size_hint().exact(), Some(5000));
    }
}
