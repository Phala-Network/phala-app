//! Large answers on their way. Each is counted until it is sent, because its
//! reader says how long that takes.

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use axum::{
    body::{Body, HttpBody},
    extract::{Request, State},
    middleware::Next,
    response::{IntoResponse, Response},
};
use http_body_util::BodyExt;
use hyper::body::Frame;
use tokio::time::Instant;

use crate::App;
use crate::error::{Error, ErrorKind, Result};
use crate::people::{Budget, Person, Room};

/// What the answers of an instance may hold.
pub const ANSWER_BYTES: usize = 1024 * 1024 * 1024;
/// Up to this an answer is part of what its connection may hold.
const SMALL: usize = 64 * 1024;
/// It is sealed and sent in pieces of this size, so that only one is held twice.
const PIECE: usize = 64 * 1024;
const SEND_TIME: Duration = Duration::from_secs(5 * 60);

/// Filled in by whoever finds out who asks.
#[derive(Clone, Default)]
pub struct Asker(Arc<OnceLock<Arc<Person>>>);

impl Asker {
    pub fn is(&self, person: &Arc<Person>) {
        let _ = self.0.set(person.clone());
    }
}

pub async fn count(State(app): State<App>, mut request: Request, next: Next) -> Response {
    let asker = Asker::default();
    request.extensions_mut().insert(asker.clone());
    let response = next.run(request).await;
    // A stream of events has no size, and is counted as a follower.
    let size = response.body().size_hint().exact().unwrap_or(0) as usize;
    let (true, Some(person)) = (size > SMALL, asker.0.get()) else {
        return response;
    };
    match rooms(person.clone(), &app.answers, size) {
        Ok(rooms) => response.map(|body| slowly(body, rooms)),
        Err(error) => error.into_response(),
    }
}

type Rooms = (Room, Room, Arc<Person>);

fn rooms(person: Arc<Person>, answers: &Budget, size: usize) -> Result<Rooms> {
    let full = |kind| Error::from(kind).retry_after(5);
    let own = person.answer_bytes.take(size);
    let own = own.ok_or_else(|| full(ErrorKind::RateLimit))?;
    let shared = answers.take(size).ok_or_else(|| full(ErrorKind::Service))?;
    Ok((own, shared, person))
}

/// Passes a body on in pieces and gives its room back at the end, which comes
/// early if the reader is too slow.
fn slowly(mut body: Body, rooms: Rooms) -> Body {
    let until = Instant::now() + SEND_TIME;
    Body::from_stream(async_stream::stream! {
        let _rooms = rooms;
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

    const MIB: usize = 1024 * 1024;

    #[tokio::test(start_paused = true)]
    async fn an_answer_is_counted_until_it_is_sent() {
        let answers = Budget::new(200 * MIB);
        let (alice, bob) = (Arc::<Person>::default(), Arc::<Person>::default());
        let send = |person: &Arc<Person>| {
            let rooms = rooms(person.clone(), &answers, 40 * MIB).map_err(|error| error.kind)?;
            Ok(slowly(Body::from(vec![7; MIB]), rooms))
        };
        // Alice reads nothing of what she asked for, and gets no more.
        let mut unread: Vec<Body> = (0..3).map(|_| send(&alice).unwrap()).collect();
        assert_eq!(send(&alice).err(), Some(ErrorKind::RateLimit));
        let whole = send(&bob).unwrap().collect().await.unwrap().to_bytes();
        assert_eq!(whole, vec![7; MIB]);
        let _others: Vec<Body> = (0..2).map(|_| send(&bob).unwrap()).collect();
        assert_eq!(send(&bob).err(), Some(ErrorKind::Service));
        // One that is read too slowly ends before its end.
        let mut slow = unread.remove(0);
        assert_eq!(
            slow.frame()
                .await
                .unwrap()
                .unwrap()
                .into_data()
                .unwrap()
                .len(),
            PIECE
        );
        tokio::time::advance(SEND_TIME + Duration::from_secs(1)).await;
        assert!(slow.frame().await.unwrap().is_err());
        assert!(slow.frame().await.is_none());
        assert!(send(&alice).is_ok());
    }
}
