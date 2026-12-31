//! Copies of chats that anybody with their link may read, without an account. A device
//! makes and seals the copy; the key is in the link, after `#`, and never comes here.
//!
//! What a link leads to is the one thing served outside the sealed channel: it is
//! ciphertext, and gets nothing from being sealed again. Strangers read it from
//! memory and connections of their own, so that they keep no member waiting.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use axum::{
    Router,
    body::Body,
    extract::{Path, State},
    http::{HeaderName, HeaderValue, StatusCode, header},
    middleware,
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::{Value, json};
use tokio::sync::Semaphore;
use tokio::time::timeout;
use tower_http::cors::CorsLayer;
use uuid::Uuid;

use crate::allowances::{Budget, Rooms};
use crate::answer::slowly;
use crate::error::{Error, ErrorKind, Result};
use crate::{App, now, routes, store};

const MIB: usize = 1024 * 1024;
/// A copy as it is sealed, with its pictures.
pub const SHARE_LIMIT: usize = 20 * MIB;
/// Links of a vault that work, and that it may make in a day.
pub const LINKS: i64 = 100;
pub const LINKS_A_DAY: i32 = 20;
/// How long a link works at most.
pub const EXPIRY_DAYS: i64 = 30;
/// A sealed secret of 32 bytes.
pub const LINK_LEN: usize = 32 + crate::crypto::OVERHEAD;

/// What copies on their way to strangers may hold: all, and those of one link.
const READ_BYTES: usize = 256 * MIB;
const LINK_READ_BYTES: usize = 64 * MIB;
/// Of the connections for strangers, one link takes no more.
const LINK_TURNS: usize = 2;
const TURN_WAIT: Duration = Duration::from_secs(5);
/// What one link gives out in a day in UTC.
const LINK_DAY_BYTES: u64 = 2 * 1024 * MIB as u64;
const DAY: u64 = 24 * 60 * 60;

/// What the readers of one link take together.
struct Link {
    turns: Semaphore,
    bytes: Budget,
}

/// What strangers take of this instance.
pub struct Readers {
    bytes: Budget,
    links: Mutex<HashMap<Uuid, Weak<Link>>>,
    /// The day, and what each link gave out on it. Only links that exist are here.
    given: Mutex<(u64, HashMap<Uuid, u64>)>,
}

impl Default for Readers {
    fn default() -> Self {
        Self {
            bytes: Budget::new(READ_BYTES),
            links: Mutex::default(),
            given: Mutex::default(),
        }
    }
}

impl Readers {
    fn link(&self, id: Uuid) -> Arc<Link> {
        let mut links = self.links.lock().expect("the lock is never poisoned");
        if let Some(link) = links.get(&id).and_then(Weak::upgrade) {
            return link;
        }
        links.retain(|_, link| link.strong_count() > 0);
        let link = Arc::new(Link {
            turns: Semaphore::new(LINK_TURNS),
            bytes: Budget::new(LINK_READ_BYTES),
        });
        links.insert(id, Arc::downgrade(&link));
        link
    }

    /// Room for one more copy, counted from here on.
    fn take(&self, id: Uuid, link: &Link, bytes: usize, day: u64) -> Result<Rooms> {
        let rooms = Rooms::take(&link.bytes, &self.bytes, bytes)?;
        let mut given = self.given.lock().expect("the lock is never poisoned");
        if given.0 != day {
            *given = (day, HashMap::new());
        }
        let given = given.1.entry(id).or_default();
        let sum = *given + bytes as u64;
        if sum > LINK_DAY_BYTES {
            return Err(Error::from(ErrorKind::RateLimit).retry_after(60 * 60));
        }
        *given = sum;
        Ok(rooms)
    }
}

/// What clients are told of it. The page's address goes into the links.
pub fn feature(page: &HeaderValue) -> Value {
    json!({
        "page": page.to_str().unwrap_or_default(),
        "maxBytes": SHARE_LIMIT,
        "maxDays": EXPIRY_DAYS,
    })
}

/// The way for the reading page at this origin, and no other page.
pub fn router(app: App, page: HeaderValue) -> Router {
    Router::new()
        .route("/v1/shares/{share}/content", get(content).head(no_head))
        .layer(middleware::from_fn(routes::log))
        .layer(middleware::map_response(unkept))
        .layer(CorsLayer::new().allow_origin(page))
        .with_state(app)
}

/// Neither a cache nor a search engine keeps an answer, a refusal included.
async fn unkept(response: Response) -> impl IntoResponse {
    let robots = HeaderName::from_static("x-robots-tag");
    let headers = [
        (header::CACHE_CONTROL, "no-store"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (robots, "noindex"),
    ];
    (headers, response)
}

/// It would cost as much as the copy, and tell nobody anything.
async fn no_head() -> impl IntoResponse {
    (StatusCode::METHOD_NOT_ALLOWED, [(header::ALLOW, "GET")])
}

async fn content(State(app): State<App>, id: Result<Path<Uuid>, impl Sized>) -> Result<Response> {
    let Path(id) = id.map_err(|_| ErrorKind::NotFound)?;
    let link = app.readers.link(id);
    let turn = timeout(TURN_WAIT, link.turns.acquire());
    let turn = turn
        .await
        .map_err(|_| Error::from(ErrorKind::RateLimit).retry_after(5))?;
    let room = |bytes| app.readers.take(id, &link, bytes, now() / DAY);
    let (ciphertext, rooms) = store::read_share(&app.database.readers, id, room).await?;
    drop(turn);
    let size = ciphertext.len();
    Ok((
        [
            (header::CONTENT_TYPE, "application/octet-stream".to_owned()),
            (header::CONTENT_LENGTH, size.to_string()),
        ],
        slowly(Body::from(ciphertext), (rooms, link)),
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_link_leaves_room_for_others_and_has_so_much_a_day() {
        let readers = Readers::default();
        let [first, other] = [1, 2].map(Uuid::from_u128);
        let (link, others) = (readers.link(first), readers.link(other));
        let held: Vec<_> = (0..3)
            .map(|_| readers.take(first, &link, SHARE_LIMIT, 7).unwrap())
            .collect();
        let refused = |link: &Arc<Link>, id, day| {
            let refused = readers.take(id, link, SHARE_LIMIT, day);
            refused.err().map(|error| error.kind)
        };
        // Whoever opens it again finds the same limits.
        assert_eq!(
            refused(&readers.link(first), first, 7),
            Some(ErrorKind::RateLimit)
        );
        assert_eq!(refused(&others, other, 7), None);
        drop(held);
        for _ in 3..LINK_DAY_BYTES as usize / SHARE_LIMIT {
            assert_eq!(refused(&link, first, 7), None);
        }
        assert_eq!(refused(&link, first, 7), Some(ErrorKind::RateLimit));
        assert_eq!(refused(&others, other, 7), None);
        assert_eq!(refused(&link, first, 8), None);
    }
}
