//! The API inside the sealed channel (`openapi.yaml`).

use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{
        DefaultBodyLimit, FromRequest, FromRequestParts, MatchedPath, Path, Query, Request, State,
    },
    http::{HeaderMap, Method, StatusCode, header, request::Parts},
    middleware::{self, Next},
    response::{
        IntoResponse, Response, Sse,
        sse::{self, KeepAlive},
    },
    routing::{delete, get, post, put},
};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use futures_util::Stream;
use serde::{Deserialize, Deserializer, de::DeserializeOwned};
use serde_json::json;
use tokio::sync::broadcast::error::RecvError;
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use crate::access::{AccessSecret, Owner};
use crate::crypto::OVERHEAD;
use crate::error::{Error, ErrorKind, Result};
use crate::issuer::Issuer;
use crate::registry::{ActiveRun, Follower};
use crate::reply::{EndState, RunEvent, Step};
use crate::runs::{self, ChatKeyIn, Started, end_event};
use crate::store::{
    self, ACCOUNT_LIMIT, Account, BLOB_LIMIT, ChangesFilter, KeyWrap, RECORD_LIMIT, RunState,
    Writer,
};
use crate::{App, now_ms};

/// The largest request: a run with images.
pub const REQUEST_LIMIT: usize = 32 * 1024 * 1024;
/// Everything but a run and a blob.
const SMALL_REQUEST_LIMIT: usize = 4 * 1024 * 1024;
const WAIT_LIMIT: u64 = 50;

pub fn router(app: App) -> Router {
    Router::new()
        .route("/v1/session", get(session))
        .route("/v1/account", delete(delete_account))
        .route("/v1/account/fresh", post(start_fresh))
        .route("/v1/account/restore", post(restore_account))
        .route("/v1/models", get(models))
        .route("/v1/keys", get(keys))
        .route("/v1/keys/{version}", put(set_key))
        .route(
            "/v1/keys/{version}/wraps/{wrap}",
            put(add_wrap).delete(remove_wrap),
        )
        .route("/v1/changes", get(changes))
        .route("/v1/chats/{chat}", put(create_chat).delete(delete_chat))
        .route("/v1/chats/{chat}/records/{record}", put(write_record))
        .route(
            "/v1/chats/{chat}/blobs/{blob}",
            put(write_blob)
                .layer(DefaultBodyLimit::max(BLOB_LIMIT + OVERHEAD))
                .get(read_blob)
                .delete(delete_blob),
        )
        .route("/v1/runs", get(active_runs))
        .route(
            "/v1/runs/{run}",
            put(start_run)
                .layer(DefaultBodyLimit::max(REQUEST_LIMIT))
                .get(run),
        )
        .route("/v1/runs/{run}/events", get(follow_run))
        .route("/v1/runs/{run}/cancel", post(cancel_run))
        .route("/v1/gateway-reports/{digest}", get(gateway_report))
        .fallback(async || Error::from(ErrorKind::NotFound))
        .layer(DefaultBodyLimit::max(SMALL_REQUEST_LIMIT))
        .layer(middleware::from_fn(log))
        .with_state(app)
}

/// The only line written about a request. The route is the pattern, not the
/// path, so no id is in it.
async fn log(request: Request, next: Next) -> Response {
    let method = method_name(request.method());
    let route = request.extensions().get::<MatchedPath>().cloned();
    let began = Instant::now();
    let response = next.run(request).await;
    tracing::info!(
        request = %Uuid::new_v4(),
        method,
        route = route.as_ref().map_or("none", MatchedPath::as_str),
        status = response.status().as_u16(),
        ms = began.elapsed().as_millis() as u64,
        "request"
    );
    response
}

/// A client may send any word as the method. Only known ones are logged.
fn method_name(method: &Method) -> &'static str {
    match *method {
        Method::GET => "GET",
        Method::HEAD => "HEAD",
        Method::POST => "POST",
        Method::PUT => "PUT",
        Method::PATCH => "PATCH",
        Method::DELETE => "DELETE",
        Method::OPTIONS => "OPTIONS",
        _ => "other",
    }
}

/// The credential of a request and who it belongs to.
struct Caller {
    issuer: Arc<Issuer>,
    subject: Arc<str>,
    credential: Zeroizing<String>,
}

impl Caller {
    fn issuer<'a>(app: &'a App, headers: &HeaderMap) -> Option<&'a Arc<Issuer>> {
        let name = headers.get("x-issuer")?.to_str().ok()?;
        app.issuers.iter().find(|issuer| issuer.name() == name)
    }

    fn credential(headers: &HeaderMap) -> Option<&str> {
        let value = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
        value
            .strip_prefix("Bearer ")
            .filter(|credential| !credential.is_empty())
    }

    async fn accounts(&self, app: &App) -> Result<Vec<Account>> {
        store::accounts(&app.pool, self.issuer.name(), &self.subject).await
    }
}

impl FromRequestParts<App> for Caller {
    type Rejection = Error;

    async fn from_request_parts(parts: &mut Parts, app: &App) -> Result<Self> {
        let (Some(issuer), Some(credential)) = (
            Self::issuer(app, &parts.headers),
            Self::credential(&parts.headers),
        ) else {
            return Err(ErrorKind::Unauthorized.into());
        };
        Ok(Self {
            subject: issuer.subject(credential).await?,
            issuer: issuer.clone(),
            credential: Zeroizing::new(credential.to_owned()),
        })
    }
}

/// A caller who has unlocked one of their accounts, perhaps a replaced one: the
/// access secret says which.
struct Holder {
    caller: Caller,
    account: Account,
    owner: Owner,
}

impl FromRequestParts<App> for Holder {
    type Rejection = Error;

    async fn from_request_parts(parts: &mut Parts, app: &App) -> Result<Self> {
        let caller = Caller::from_request_parts(parts, app).await?;
        let accounts = caller.accounts(app).await?;
        if accounts.is_empty() {
            return Err(ErrorKind::NotFound.into());
        }
        let secret = AccessSecret::from_headers(&parts.headers).ok_or(ErrorKind::Locked)?;
        let opened = accounts.into_iter().find(|account| {
            let verifier = account.access_verifier.as_deref();
            verifier.is_some_and(|verifier| secret.opens(verifier))
        });
        let account = opened.ok_or(ErrorKind::Locked)?;
        let owner = Owner::new(caller.issuer.name(), caller.subject.clone(), &secret);
        Ok(Self {
            caller,
            account,
            owner,
        })
    }
}

/// A caller who has unlocked the current account. What a sign-in key alone may
/// do takes a `Caller` instead.
struct Member {
    caller: Caller,
    account: Uuid,
    owner: Owner,
}

impl FromRequestParts<App> for Member {
    type Rejection = Error;

    async fn from_request_parts(parts: &mut Parts, app: &App) -> Result<Self> {
        let Holder {
            caller,
            account,
            owner,
        } = Holder::from_request_parts(parts, app).await?;
        if account.kept_until.is_some() {
            return Err(ErrorKind::Replaced.into());
        }
        let account = account.id;
        Ok(Self {
            caller,
            account,
            owner,
        })
    }
}

/// Path parameters, and a query, whose refusals repeat nothing.
struct Params<T>(T);

impl<T: DeserializeOwned + Send> FromRequestParts<App> for Params<T> {
    type Rejection = Error;

    async fn from_request_parts(parts: &mut Parts, app: &App) -> Result<Self> {
        let Path(params) = Path::from_request_parts(parts, app)
            .await
            .map_err(|_| ErrorKind::InvalidRequest)?;
        Ok(Self(params))
    }
}

struct Asked<T>(T);

impl<T: DeserializeOwned> FromRequestParts<App> for Asked<T> {
    type Rejection = Error;

    async fn from_request_parts(parts: &mut Parts, app: &App) -> Result<Self> {
        let Query(query) = Query::from_request_parts(parts, app)
            .await
            .map_err(|_| ErrorKind::InvalidRequest)?;
        Ok(Self(query))
    }
}

struct Content(Bytes);

impl FromRequest<App> for Content {
    type Rejection = Error;

    async fn from_request(request: Request, app: &App) -> Result<Self> {
        let bytes = Bytes::from_request(request, app).await;
        Ok(Self(bytes.map_err(|_| ErrorKind::TooLarge)?))
    }
}

struct Body<T>(T);

impl<T: DeserializeOwned> FromRequest<App> for Body<T> {
    type Rejection = Error;

    async fn from_request(request: Request, app: &App) -> Result<Self> {
        let Content(bytes) = Content::from_request(request, app).await?;
        // Its own message could repeat the content.
        let body = serde_json::from_slice(&bytes).map_err(|_| ErrorKind::InvalidRequest)?;
        Ok(Self(body))
    }
}

pub fn from_base64<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<u8>, D::Error> {
    let mut text = String::deserialize(deserializer)?;
    let bytes = BASE64
        .decode(&text)
        .map_err(|_| serde::de::Error::custom("not base64"));
    text.zeroize();
    bytes
}

/// A wrapped key is small; the limit only keeps nonsense out.
pub fn wrapped_key<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<u8>, D::Error> {
    let key = from_base64(deserializer)?;
    if key.is_empty() || key.len() > 1024 {
        return Err(serde::de::Error::custom("not a wrapped key"));
    }
    Ok(key)
}

fn check_wrap(wrap: &KeyWrap) -> Result<()> {
    let verifier = &wrap.removal_verifier;
    let hash = verifier.len() == 64 && hex::decode(verifier).is_ok();
    if wrap.wrapped.is_empty() || wrap.wrapped.len() > 8192 || !hash {
        return Err(ErrorKind::InvalidRequest.into());
    }
    Ok(())
}

async fn session(State(app): State<App>, caller: Caller) -> Result<Response> {
    store::open_account(&app.pool, caller.issuer.name(), &caller.subject).await?;
    session_of(&app, &caller).await
}

async fn session_of(app: &App, caller: &Caller) -> Result<Response> {
    let mut accounts = caller.accounts(app).await?;
    let replaced = accounts.split_off(accounts.len().min(1));
    let account = accounts
        .pop()
        .filter(|account| account.kept_until.is_none());
    let mut body = json!(account.ok_or(ErrorKind::NotFound)?);
    body["replaced"] = json!(replaced);
    body["issuer"] = caller.issuer.name().into();
    body["limits"] = json!({
        "account_bytes": ACCOUNT_LIMIT,
        "record_bytes": RECORD_LIMIT,
        "blob_bytes": BLOB_LIMIT,
        "request_bytes": REQUEST_LIMIT,
    });
    Ok(Json(body).into_response())
}

async fn delete_account(State(app): State<App>, holder: Holder) -> Result<StatusCode> {
    let account = holder.account.id;
    store::delete_account(&app.pool, account).await?;
    runs::drop_deleted(&app, &app.registry.held_by(account)).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn start_fresh(State(app): State<App>, caller: Caller) -> Result<Response> {
    store::start_fresh(&app.pool, caller.issuer.name(), &caller.subject).await?;
    session_of(&app, &caller).await
}

async fn restore_account(State(app): State<App>, holder: Holder) -> Result<Response> {
    let Holder {
        caller, account, ..
    } = holder;
    let issuer = caller.issuer.name();
    store::restore_account(&app.pool, issuer, &caller.subject, account.id).await?;
    session_of(&app, &caller).await
}

async fn models(caller: Caller) -> Result<Response> {
    let models = caller.issuer.gateway.models(&caller.credential).await?;
    Ok(([(header::CONTENT_TYPE, "application/json")], models).into_response())
}

async fn gateway_report(member: Member, Params(digest): Params<String>) -> Result<Response> {
    let report = member.caller.issuer.gateway.report(&digest);
    Ok(Json(report.ok_or(ErrorKind::NotFound)?).into_response())
}

#[derive(Deserialize)]
struct KeysQuery {
    account: Option<Uuid>,
}

/// To unlock, so before there is an access secret.
async fn keys(
    State(app): State<App>,
    caller: Caller,
    Asked(query): Asked<KeysQuery>,
) -> Result<Response> {
    let account = caller.accounts(&app).await?.into_iter().find(|account| {
        let current = account.kept_until.is_none();
        query.account.map_or(current, |asked| account.id == asked)
    });
    let account = account.ok_or(ErrorKind::NotFound)?.id;
    let (version, wraps) = store::keys(&app.pool, account).await?;
    Ok(Json(json!({ "version": version, "wraps": wraps })).into_response())
}

#[derive(Deserialize)]
struct SetKey {
    #[serde(with = "hex::serde")]
    access_verifier: [u8; 32],
    wraps: Vec<KeyWrap>,
    chat_keys: HashMap<Uuid, WrappedKey>,
}

#[derive(Deserialize)]
#[serde(transparent)]
struct WrappedKey(#[serde(deserialize_with = "wrapped_key")] Vec<u8>);

async fn set_key(
    State(app): State<App>,
    caller: Caller,
    Params(version): Params<i32>,
    headers: HeaderMap,
    Body(body): Body<SetKey>,
) -> Result<StatusCode> {
    let chat_keys = body.chat_keys.into_iter();
    let chat_keys = chat_keys.map(|(chat, key)| (chat, key.0)).collect();
    body.wraps.iter().try_for_each(check_wrap)?;
    let secret = AccessSecret::from_headers(&headers);
    let current = caller.accounts(&app).await?.into_iter().next();
    let current = current.filter(|account| account.kept_until.is_none());
    let account = current.ok_or(ErrorKind::NotFound)?.id;
    let mut writer = Writer::begin(&app.pool, account).await?;
    writer
        .set_key(
            version,
            secret.as_ref(),
            body.access_verifier,
            &body.wraps,
            &chat_keys,
        )
        .await?;
    writer.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn add_wrap(
    State(app): State<App>,
    member: Member,
    Params((version, id)): Params<(i32, Uuid)>,
    Body(wrap): Body<KeyWrap>,
) -> Result<StatusCode> {
    check_wrap(&wrap)?;
    if wrap.id != id {
        return Err(ErrorKind::InvalidRequest.into());
    }
    let mut writer = Writer::begin(&app.pool, member.account).await?;
    writer.add_wrap(version, &wrap).await?;
    writer.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct RemoveWrap {
    #[serde(deserialize_with = "from_base64")]
    removal_secret: Vec<u8>,
}

async fn remove_wrap(
    State(app): State<App>,
    member: Member,
    Params((version, id)): Params<(i32, Uuid)>,
    Body(body): Body<RemoveWrap>,
) -> Result<StatusCode> {
    let mut writer = Writer::begin(&app.pool, member.account).await?;
    writer
        .remove_wrap(version, id, &body.removal_secret)
        .await?;
    writer.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct ChangesQuery {
    #[serde(default)]
    after: i64,
    #[serde(default)]
    wait: u64,
    chat: Option<Uuid>,
    #[serde(default)]
    summaries: bool,
}

async fn changes(
    State(app): State<App>,
    member: Member,
    Asked(query): Asked<ChangesQuery>,
) -> Result<Response> {
    let filter = ChangesFilter {
        chat: query.chat,
        summaries: query.summaries,
    };
    let until = tokio::time::Instant::now() + Duration::from_secs(query.wait.min(WAIT_LIMIT));
    // Listen before looking, so that no change falls in between.
    let mut changed = app.changed.subscribe();
    loop {
        let found = store::changes(&app.pool, member.account, query.after, filter).await?;
        let none = found.chats.is_empty() && found.records.is_empty();
        if !none || tokio::time::Instant::now() >= until {
            return Ok(Json(found).into_response());
        }
        let _ = tokio::time::timeout_at(until, async {
            loop {
                match changed.recv().await {
                    Ok(account) if account != member.account => {}
                    // Something may have been missed: look.
                    Ok(_) | Err(RecvError::Lagged(_)) => return,
                    Err(RecvError::Closed) => std::future::pending().await,
                }
            }
        })
        .await;
    }
}

async fn create_chat(
    State(app): State<App>,
    member: Member,
    Params(chat): Params<Uuid>,
    Body(key): Body<ChatKeyIn>,
) -> Result<StatusCode> {
    let mut writer = Writer::begin(&app.pool, member.account).await?;
    writer
        .create_chat(chat, &key.wrapped_key, key.key_version)
        .await?;
    writer.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn delete_chat(
    State(app): State<App>,
    member: Member,
    Params(chat): Params<Uuid>,
) -> Result<StatusCode> {
    let mut writer = Writer::begin(&app.pool, member.account).await?;
    writer.delete_chat(chat).await?;
    writer.commit().await?;
    // The other instances are told by the commit.
    runs::drop_deleted(&app, &app.registry.held_by(member.account)).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct RecordWrite {
    revision: i64,
    #[serde(deserialize_with = "from_base64")]
    ciphertext: Vec<u8>,
}

async fn write_record(
    State(app): State<App>,
    member: Member,
    Params((chat, record)): Params<(Uuid, Uuid)>,
    Body(body): Body<RecordWrite>,
) -> Result<StatusCode> {
    let mut writer = Writer::begin(&app.pool, member.account).await?;
    writer
        .write_record(chat, record, body.revision, &body.ciphertext)
        .await?;
    writer.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn write_blob(
    State(app): State<App>,
    member: Member,
    Params((chat, blob)): Params<(Uuid, Uuid)>,
    body: Bytes,
) -> Result<StatusCode> {
    if body.len() > BLOB_LIMIT + OVERHEAD {
        return Err(ErrorKind::TooLarge.into());
    }
    let mut writer = Writer::begin(&app.pool, member.account).await?;
    writer.write_blob(chat, blob, &body).await?;
    writer.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn read_blob(
    State(app): State<App>,
    member: Member,
    Params((chat, blob)): Params<(Uuid, Uuid)>,
) -> Result<Response> {
    let ciphertext = store::read_blob(&app.pool, member.account, chat, blob).await?;
    Ok((
        [(header::CONTENT_TYPE, "application/octet-stream")],
        ciphertext,
    )
        .into_response())
}

async fn delete_blob(
    State(app): State<App>,
    member: Member,
    Params((chat, blob)): Params<(Uuid, Uuid)>,
) -> Result<StatusCode> {
    let mut writer = Writer::begin(&app.pool, member.account).await?;
    writer.delete_blob(chat, blob).await?;
    writer.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn active_runs(State(app): State<App>, member: Member) -> Result<Response> {
    let runs = store::active_runs(&app.pool, member.account).await?;
    Ok(Json(json!({ "runs": runs })).into_response())
}

async fn start_run(
    State(app): State<App>,
    member: Member,
    Params(id): Params<Uuid>,
    Content(body): Content,
) -> Result<Response> {
    let Member {
        caller,
        account,
        owner,
    } = member;
    let Caller {
        issuer, credential, ..
    } = caller;
    let started = runs::start(app, issuer, credential, owner, account, id, body).await?;
    Ok(match started {
        Started::Now(run) => (StatusCode::CREATED, Json(run)).into_response(),
        Started::Before(run) => Json(run).into_response(),
    })
}

async fn run(State(app): State<App>, member: Member, Params(id): Params<Uuid>) -> Result<Response> {
    let run = store::find_run(&app.pool, member.account, id)
        .await?
        .ok_or(ErrorKind::NotFound)?;
    Ok(Json(run).into_response())
}

async fn cancel_run(
    State(app): State<App>,
    member: Member,
    Params(id): Params<Uuid>,
) -> Result<Response> {
    Ok(Json(runs::cancel(&app, &member.owner, member.account, id).await?).into_response())
}

#[derive(Deserialize)]
struct FollowQuery {
    #[serde(default)]
    after: usize,
}

async fn follow_run(
    State(app): State<App>,
    member: Member,
    Params(id): Params<Uuid>,
    Asked(query): Asked<FollowQuery>,
) -> Result<Response> {
    let key = (member.account, id);
    // Another instance may have deleted the chat a moment ago.
    if app.registry.get(key).is_some() {
        runs::drop_deleted(&app, &[key]).await?;
    }
    if let Some(active) = app.registry.get_as(&member.owner, key)? {
        let follower = app.registry.follow(&active)?;
        return Ok(Sse::new(events(active, follower, query.after))
            .keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
            .into_response());
    }
    let run = store::find_run(&app.pool, member.account, id)
        .await?
        .ok_or(ErrorKind::NotFound)?;
    let state = match run.state {
        RunState::Running if run.instance == app.config.instance => {
            // Claimed a moment ago, and not in the registry yet.
            return Err(Error::from(ErrorKind::Service).retry_after(1));
        }
        RunState::Running => return Err(Error::from(ErrorKind::WrongInstance).about(run)),
        RunState::Done => EndState::Done,
        RunState::Stopped => EndState::Stopped,
        RunState::Failed => EndState::Failed,
        RunState::Interrupted => EndState::Interrupted,
    };
    let error = run.error.clone().map(ErrorKind::from_name);
    let mut event = end_event(state, error.map(Into::into));
    if let crate::reply::Event::End { revision, .. } = &mut event {
        *revision = store::reply_revision(&app.pool, member.account, &run).await?;
    }
    let end = sse_event(&RunEvent {
        cursor: query.after + 1,
        at: now_ms(),
        event,
    });
    Ok(Sse::new(futures_util::stream::iter([end])).into_response())
}

fn events(
    run: Arc<ActiveRun>,
    follower: Follower,
    after: usize,
) -> impl Stream<Item = Result<sse::Event, Infallible>> {
    async_stream::stream! {
        let _follower = follower;
        let mut log = run.log.subscribe();
        let mut cursor = after;
        let opening = log.borrow_and_update().open(after);
        for event in opening {
            // The reader may have been slow, and the chat deleted since.
            if log.borrow().gone() {
                break;
            }
            cursor = event.cursor;
            yield sse_event(&event);
        }
        loop {
            let next = log.borrow_and_update().next(cursor);
            match next {
                Step::Event(event) => {
                    cursor = event.cursor;
                    yield sse_event(&event);
                }
                Step::Wait => {
                    if log.changed().await.is_err() {
                        return;
                    }
                }
                Step::Lost | Step::Over => return,
                Step::Gone => {
                    let event = end_event(EndState::Stopped, None);
                    yield sse_event(&RunEvent { cursor: cursor + 1, at: now_ms(), event });
                    return;
                }
            }
        }
    }
}

fn sse_event(event: &RunEvent) -> Result<sse::Event, Infallible> {
    let data = serde_json::to_string(event).expect("an event serializes");
    Ok(sse::Event::default()
        .id(event.cursor.to_string())
        .data(data))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Timing;
    use crate::reply::{Event, ReplyLog};
    use crate::store::NewRun;
    use http_body_util::BodyExt;
    use sqlx::PgPool;

    #[sqlx::test]
    async fn a_slow_follower_reads_nothing_of_a_chat_deleted_meanwhile(pool: PgPool) {
        let app = App::idle(pool.clone(), Timing::default());
        let account = store::open_account(&pool, "redpill", "alice").await;
        let account = account.unwrap().id;
        let (chat, id) = (Uuid::now_v7(), Uuid::now_v7());
        sqlx::query("update accounts set key_version = 1, access_verifier = '\\x00'")
            .execute(&pool)
            .await
            .unwrap();
        let mut writer = Writer::begin(&pool, account).await.unwrap();
        writer.create_chat(chat, b"wrapped", 1).await.unwrap();
        let run = NewRun {
            id,
            reply: Some((chat, Uuid::now_v7())),
            instance: "here",
            state: RunState::Done,
            lease_seconds: 0.0,
        };
        writer.insert_run(run).await.unwrap();
        writer.commit().await.unwrap();

        let mut log = ReplyLog::new(id, 0, "model".into(), None);
        for event in [
            Event::Text {
                text: "PLANTED".into(),
            },
            Event::Title {
                title: "PLANTED".into(),
            },
            end_event(EndState::Done, None),
        ] {
            log.push(1, event);
        }
        let active = Arc::new(ActiveRun::new(
            Owner::alice(),
            log,
            app.registry.room(1).unwrap(),
        ));
        app.registry.insert((account, id), active.clone());
        let follower = app.registry.follow(&active).unwrap();
        let mut body = Sse::new(events(active.clone(), follower, 0))
            .into_response()
            .into_body();
        let first = body.frame().await.unwrap().unwrap().into_data().unwrap();
        assert!(first.starts_with(b"id: 1"));

        // The registry lets go of the finished run while the follower is slow.
        app.registry.finish((account, id), &active);
        drop(active);
        app.registry.release((account, id));
        let mut writer = Writer::begin(&pool, account).await.unwrap();
        writer.delete_chat(chat).await.unwrap();
        writer.commit().await.unwrap();
        let held = app.registry.held_by(account);
        runs::drop_deleted(&app, &held).await.unwrap();

        let rest = body.collect().await.unwrap().to_bytes();
        let rest = String::from_utf8(rest.to_vec()).unwrap();
        assert!(!rest.contains("PLANTED"), "{rest}");
        assert!(rest.contains(r#""state":"stopped""#), "{rest}");
        assert!(app.registry.held().is_empty());
    }
}
