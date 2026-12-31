//! Large answers on their way. Each is counted until it is sent, because its
//! reader says how long that takes.

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use axum::{
    body::{Body, HttpBody},
    extract::{Request, State},
    http::{HeaderValue, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use http_body_util::BodyExt;
use hyper::body::Frame;
use tokio::time::Instant;

use crate::App;
use crate::allowances::{Allowance, Rooms};
use crate::error::{Error, ErrorKind, Result};
use crate::sizes;

/// What the answers of an instance may hold.
pub const ANSWER_BYTES: usize = 1024 * 1024 * 1024;
/// Up to this an answer is part of what its connection may hold.
const SMALL: usize = 64 * 1024;
/// It is sealed and sent in pieces of this size, so that only one is held twice.
const PIECE: usize = 64 * 1024;
pub const EVENTS: HeaderValue = HeaderValue::from_static("text/event-stream");
const SEND_TIME: Duration = Duration::from_secs(5 * 60);

/// Filled in by whoever finds out who asks, and how much.
#[derive(Clone, Default)]
pub struct Asker(Arc<Mutex<Asked>>);

#[derive(Default)]
struct Asked {
    allowance: Option<Arc<Allowance>>,
    rooms: Option<Rooms>,
}

impl Asker {
    fn asked(&self) -> MutexGuard<'_, Asked> {
        self.0.lock().expect("the asker's lock is never poisoned")
    }

    pub fn is(&self, allowance: &Arc<Allowance>) {
        self.asked().allowance = Some(allowance.clone());
    }

    /// Takes the room for a large answer. Asked before one is read from the
    /// database, so that what cannot be sent is not read.
    pub fn make_room(&self, app: &App, bytes: usize) -> Result<()> {
        let mut asked = self.asked();
        // Every request that reads something large comes from somebody known.
        let allowance = asked.allowance.clone().ok_or(ErrorKind::Service)?;
        let take = |bytes| Rooms::take(&allowance.answer_bytes, &app.answers, bytes);
        match &mut asked.rooms {
            Some(rooms) => match rooms.missing(bytes) {
                0 => rooms.shrink(bytes),
                missing => rooms.grow(take(missing)?),
            },
            none => *none = Some(take(bytes)?),
        }
        Ok(())
    }
}

pub async fn count(State(app): State<App>, mut request: Request, next: Next) -> Response {
    let asker = Asker::default();
    request.extensions_mut().insert(asker.clone());
    let response = next.run(request).await;
    // It has no size, and is counted as a follower.
    if response.headers().get(header::CONTENT_TYPE) == Some(&EVENTS) {
        return response;
    }
    let response = sizes::fill_content(response).await;
    let size = response.body().size_hint().exact().unwrap_or(u64::MAX);
    if size <= SMALL as u64 {
        return response;
    }
    match asker.make_room(&app, size as usize) {
        Ok(()) => response.map(|body| slowly(body, asker)),
        Err(error) => error.into_response(),
    }
}

/// Passes a body on in pieces and gives its room back at the end, which comes
/// early if the reader is too slow.
pub fn slowly(mut body: Body, room: impl Send + 'static) -> Body {
    let until = Instant::now() + SEND_TIME;
    Body::from_stream(async_stream::stream! {
        let _room = room;
        while let Some(frame) = body.frame().await {
            let mut data = match frame.map(Frame::into_data) {
                Ok(Ok(data)) => data,
                Ok(Err(_)) => continue,
                Err(error) => {
                    yield Err(error);
                    return;
                }
            };
            while !data.is_empty() {
                if Instant::now() > until {
                    yield Err(axum::Error::new(Error::from(ErrorKind::Timeout)));
                    return;
                }
                yield Ok(data.split_to(data.len().min(PIECE)));
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Timing;
    use sqlx::PgPool;

    const MIB: usize = 1024 * 1024;

    #[sqlx::test(migrations = false)]
    async fn an_answer_is_counted_until_it_is_sent(pool: PgPool) {
        let app = App::idle(pool, Timing::default());
        let (alice, bob) = (Arc::<Allowance>::default(), Arc::<Allowance>::default());
        let send = |allowance: &Arc<Allowance>, bytes: usize| {
            let asker = Asker::default();
            asker.is(allowance);
            asker.make_room(&app, 40 * MIB)?;
            // What is known of the size before it is read need not be exact.
            asker.make_room(&app, bytes)?;
            Ok::<_, Error>(slowly(Body::from(vec![7; MIB]), asker))
        };
        // Alice reads nothing of what she asked for, and gets no more.
        let mut unread: Vec<Body> = (0..2).map(|_| send(&alice, 50 * MIB).unwrap()).collect();
        let refused = send(&alice, 30 * MIB).err().unwrap();
        assert_eq!(refused.kind, ErrorKind::RateLimit);
        let small = send(&alice, 20 * MIB).err().unwrap();
        assert_eq!(small.kind, ErrorKind::RateLimit);
        let whole = send(&bob, MIB).unwrap().collect().await.unwrap().to_bytes();
        assert_eq!(whole, vec![7; MIB]);
        // One that is read too slowly ends before its end.
        tokio::time::pause();
        let mut slow = unread.remove(0);
        let first = slow.frame().await.unwrap().unwrap().into_data().unwrap();
        assert_eq!(first.len(), PIECE);
        tokio::time::advance(SEND_TIME + Duration::from_secs(1)).await;
        assert!(slow.frame().await.unwrap().is_err());
        assert!(slow.frame().await.is_none());
        assert!(send(&alice, 50 * MIB).is_ok());
    }
}
