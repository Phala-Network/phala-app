//! The API inside the sealed channel (`openapi.yaml`).

use std::collections::{HashMap, VecDeque};
use std::convert::Infallible;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::{
    Json, Router,
    body::{self, Bytes},
    extract::{
        DefaultBodyLimit, FromRequest, FromRequestParts, MatchedPath, Path, Query, Request, State,
    },
    http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header, request::Parts},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use futures_util::Stream;
use serde::{Deserialize, Deserializer, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use time::OffsetDateTime;
use tokio::sync::broadcast::error::RecvError;
use tokio::time::MissedTickBehavior;
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use crate::access::{AccessSecret, Owner};
use crate::allowances::{Allowance, Turn};
use crate::answer::{self, Asker};
use crate::crypto::OVERHEAD;
use crate::error::{Error, ErrorKind, Result};
use crate::issuer::Issuer;
use crate::job::end_event;
use crate::link::ProvenReport;
use crate::push;
use crate::registry::{ActiveRun, Follower};
use crate::reply::{EndState, RunEvent, Step};
use crate::request::{ChatKeyIn, LIMIT_BYTES, LIMIT_SECONDS};
use crate::research::{self, Steer};
use crate::runs::{self, Started};
use crate::search::PROVIDER;
use crate::shares::{self, SHARE_LIMIT};
use crate::store::{
    self, BLOB_LIMIT, Changes, ChangesFilter, Chat, Erasure, KeyWrap, NewDeleteDate, NewShare,
    NewVault, PushAddress, RECORD_LIMIT, RUN_FILES, Removed, Run, Vault, Writer,
};
use crate::transcription::{self, Form, RECORDING_LIMIT, RECORDING_SECONDS, Transcript};
use crate::workspace::FILE_LIMIT;
use crate::{App, now_ms, sizes};

/// The largest request: a run with images.
pub const REQUEST_LIMIT: usize = 32 * 1024 * 1024;
/// Everything but a run and a blob.
const SMALL_REQUEST_LIMIT: usize = 4 * 1024 * 1024;
const WAIT_LIMIT: u64 = 50;
/// How often a follower of a run is sent a piece, whatever has happened.
const TICK: Duration = Duration::from_millis(100);
/// A piece with so many bytes of events is sent, and the next one at once.
const PIECE: usize = 64 * 1024;
/// A client that asks for it (`?1`) gets zeros after a blob, and the blob's size.
const ACCEPT_PADDING: HeaderName = HeaderName::from_static("accept-padding");
const CONTENT_SIZE: HeaderName = HeaderName::from_static("content-size");
/// A client says so (`?1`) while it is in front of its user.
const IN_FRONT: HeaderName = HeaderName::from_static("in-front");
/// What one request may set or erase.
const DELETE_DATES: usize = 1000;
const ERASED_MESSAGES: usize = 1000;
const ERASED_COMPACTIONS: usize = 1000;
/// What a page of `/v1/removed` takes, in base64.
const REMOVED_ROOM: usize = 8 * 1024 * 1024;
const ERASED_BLOBS: usize = 10_000;

pub fn router(app: App) -> Router {
    Router::new()
        .route("/v1/invitation", put(invitation))
        .route("/v1/vaults", get(vaults))
        .route("/v1/vaults/{vault}", put(create_vault))
        .route("/v1/vaults/{vault}/deletion", post(ask_deletion))
        .route("/v1/vault", get(vault).delete(delete_vault))
        .route("/v1/models", get(models))
        .route("/v1/features", get(features))
        .route(
            "/v1/transcriptions",
            post(transcribe).layer(DefaultBodyLimit::max(RECORDING_LIMIT)),
        )
        .route("/v1/keys/{version}", put(rotate_key))
        .route(
            "/v1/keys/{version}/wraps/{wrap}",
            put(add_wrap).delete(remove_wrap),
        )
        .route("/v1/changes", get(changes))
        .route("/v1/inventory", get(inventory))
        .route("/v1/removed", get(removed).post(bring_back))
        .route("/v1/chats/{chat}", put(create_chat).delete(delete_chat))
        .route("/v1/chats/delete-at", post(set_delete_dates))
        .route("/v1/chats/{chat}/bin", put(bin_chat).delete(restore_chat))
        .route("/v1/chats/{chat}/erase", post(erase))
        .route("/v1/chats/{chat}/records/{record}", put(write_record))
        .route(
            "/v1/chats/{chat}/blobs/{blob}",
            put(write_blob)
                .layer(DefaultBodyLimit::max(BLOB_LIMIT + OVERHEAD))
                .get(read_blob)
                .delete(delete_blob),
        )
        .route("/v1/shares", get(shares).delete(end_shares))
        .route(
            "/v1/shares/{share}",
            put(create_share)
                .layer(DefaultBodyLimit::max(SHARE_LIMIT))
                .delete(end_share),
        )
        .route("/v1/push/{device}", put(keep_push).delete(forget_push))
        .route("/v1/runs", get(active_runs))
        .route(
            "/v1/runs/{run}",
            put(start_run)
                .layer(DefaultBodyLimit::max(REQUEST_LIMIT))
                .get(run),
        )
        .route(
            "/v1/runs/{run}/files/{file}",
            put(write_run_file).layer(DefaultBodyLimit::max(BLOB_LIMIT + OVERHEAD)),
        )
        .route("/v1/runs/{run}/events", get(follow_run))
        .route("/v1/runs/{run}/cancel", post(cancel_run))
        .route("/v1/runs/{run}/steer", post(steer_run))
        .route("/v1/runs/{run}/folder", post(folder_step))
        .route("/v1/gateway-reports/{digest}", get(gateway_report))
        .fallback(async || Error::from(ErrorKind::NotFound))
        .layer(DefaultBodyLimit::max(SMALL_REQUEST_LIMIT))
        .layer(middleware::from_fn_with_state(app.clone(), answer::count))
        .layer(middleware::from_fn(log))
        .with_state(app)
}

/// The only line written about a request. The route is the pattern, not the
/// path, so no id is in it.
pub async fn log(request: Request, next: Next) -> Response {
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
struct SignIn {
    issuer: &'static str,
    subject: Arc<str>,
    credential: Zeroizing<String>,
}

impl SignIn {
    /// Of somebody who may use the service.
    async fn of(parts: &Parts, app: &App) -> Result<Self> {
        let sign_in = Self::of_anybody(parts, app).await?;
        if let Some(guests) = &app.guests {
            let requests = &app.database.requests;
            guests
                .check(requests, sign_in.issuer, &sign_in.subject)
                .await?;
        }
        Ok(sign_in)
    }

    async fn of_anybody(parts: &Parts, app: &App) -> Result<Self> {
        let headers = &parts.headers;
        let (Some(issuer), Some(credential)) =
            (Self::issuer(app, headers), Self::credential(headers))
        else {
            return Err(ErrorKind::Unauthorized.into());
        };
        Ok(Self {
            subject: issuer.subject(credential).await?,
            issuer: issuer.name(),
            credential: Zeroizing::new(credential.to_owned()),
        })
    }

    fn user(&self) -> (&'static str, &Arc<str>) {
        (self.issuer, &self.subject)
    }

    fn issuer<'a>(app: &'a App, headers: &HeaderMap) -> Option<&'a Issuer> {
        let name = headers.get("x-issuer")?.to_str().ok()?;
        app.issuers.iter().find(|issuer| issuer.name() == name)
    }

    fn credential(headers: &HeaderMap) -> Option<&str> {
        let value = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
        value
            .strip_prefix("Bearer ")
            .filter(|credential| !credential.is_empty())
    }

    /// What the request, and its answer, count towards.
    fn allowance(&self, parts: &Parts, app: &App, secret: Option<&AccessSecret>) -> Arc<Allowance> {
        let shown = match secret {
            Some(secret) => secret.verifier(),
            None => Sha256::digest(self.credential.as_bytes()).into(),
        };
        let allowance = app.allowances.of(self.issuer, self.subject.clone(), shown);
        if let Some(asker) = parts.extensions.get::<Asker>() {
            asker.is(&allowance);
        }
        allowance
    }
}

/// Somebody with a sign-in key, and what that alone may do.
struct Caller {
    sign_in: SignIn,
    _turn: Turn,
}

impl FromRequestParts<App> for Caller {
    type Rejection = Error;

    async fn from_request_parts(parts: &mut Parts, app: &App) -> Result<Self> {
        let sign_in = SignIn::of(parts, app).await?;
        Ok(Self {
            _turn: sign_in.allowance(parts, app, None).turn().await?,
            sign_in,
        })
    }
}

/// Somebody with a sign-in key who may not be let in yet.
struct Newcomer(Caller);

impl FromRequestParts<App> for Newcomer {
    type Rejection = Error;

    async fn from_request_parts(parts: &mut Parts, app: &App) -> Result<Self> {
        let sign_in = SignIn::of_anybody(parts, app).await?;
        Ok(Self(Caller {
            _turn: sign_in.allowance(parts, app, None).turn().await?,
            sign_in,
        }))
    }
}

/// Somebody who has unlocked one of their vaults: the access secret says which.
struct Member {
    sign_in: SignIn,
    allowance: Arc<Allowance>,
    asker: Asker,
    /// None while the request only waits.
    turn: Option<Turn>,
    owner: Owner,
    secret: AccessSecret,
    vault: Vault,
}

impl FromRequestParts<App> for Member {
    type Rejection = Error;

    async fn from_request_parts(parts: &mut Parts, app: &App) -> Result<Self> {
        let sign_in = SignIn::of(parts, app).await?;
        let secret = AccessSecret::from_headers(&parts.headers).ok_or(ErrorKind::Locked)?;
        // Counted by the secret before it is known to open anything. A wrong one
        // counts for itself.
        let allowance = sign_in.allowance(parts, app, Some(&secret));
        let turn = Some(allowance.turn().await?);
        let (issuer, subject) = sign_in.user();
        let requests = &app.database.requests;
        let vault = store::unlock(requests, issuer, subject, &secret).await?;
        store::note_use(requests, &vault).await?;
        Ok(Self {
            owner: Owner::new(issuer, subject.clone(), &secret),
            sign_in,
            allowance,
            asker: parts.extensions.get().cloned().unwrap_or_default(),
            turn,
            secret,
            vault,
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

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct VaultsQuery {
    after: Option<Uuid>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Invitation {
    code: String,
}

/// Where nobody needs an invitation, any code is good.
async fn invitation(
    State(app): State<App>,
    Newcomer(caller): Newcomer,
    Body(body): Body<Invitation>,
) -> Result<StatusCode> {
    if let Some(guests) = &app.guests {
        let (issuer, subject) = caller.sign_in.user();
        let requests = &app.database.requests;
        guests.invite(requests, issuer, subject, &body.code).await?;
    }
    Ok(StatusCode::NO_CONTENT)
}

/// To unlock one, so before there is an access secret.
async fn vaults(
    State(app): State<App>,
    caller: Caller,
    Asked(query): Asked<VaultsQuery>,
) -> Result<Json<Value>> {
    let (issuer, subject) = caller.sign_in.user();
    let requests = &app.database.requests;
    let (vaults, more) = store::vaults(requests, issuer, subject, query.after).await?;
    let sharing = app.share_page.is_some();
    Ok(Json(
        json!({ "vaults": vaults, "more": more, "sharing": sharing }),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateVault {
    #[serde(with = "hex::serde")]
    access_verifier: [u8; 32],
    wraps: Vec<KeyWrap>,
    seen: Vec<Uuid>,
}

async fn create_vault(
    State(app): State<App>,
    caller: Caller,
    Params(id): Params<Uuid>,
    Body(body): Body<CreateVault>,
) -> Result<StatusCode> {
    body.wraps.iter().try_for_each(check_wrap)?;
    let new = NewVault {
        id,
        access_verifier: body.access_verifier,
        wraps: &body.wraps,
        seen: &body.seen,
    };
    let (issuer, subject) = caller.sign_in.user();
    store::create_vault(&app.database.requests, issuer, subject, new).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn ask_deletion(
    State(app): State<App>,
    caller: Caller,
    Params(id): Params<Uuid>,
) -> Result<Json<Value>> {
    let (issuer, subject) = caller.sign_in.user();
    let day = store::ask_deletion(&app.database.requests, issuer, subject, id).await?;
    Ok(Json(json!({ "deletes_on": day })))
}

async fn vault(member: Member) -> Json<Value> {
    let mut body = json!(member.vault);
    body["limits"] = json!({
        "vault_bytes": member.vault.limit_bytes,
        "record_bytes": RECORD_LIMIT,
        "blob_bytes": BLOB_LIMIT,
        "request_bytes": REQUEST_LIMIT,
    });
    Json(body)
}

async fn delete_vault(State(app): State<App>, member: Member) -> Result<StatusCode> {
    let mark = member.secret.deletion_mark(member.vault.id);
    store::delete_vault(&app.database.requests, member.vault.id, Some(mark)).await?;
    clear_deleted(&app, member.vault.id).await
}

/// Removes what was deleted in a vault, from this instance's memory and from the
/// database. The other instances were told when it was deleted.
async fn clear_deleted(app: &App, vault: Uuid) -> Result<StatusCode> {
    runs::drop_deleted(app, &app.registry.held_by(vault)).await?;
    store::remove_deleted(&app.database.requests, vault).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn models(State(app): State<App>, caller: Caller) -> Result<Json<Value>> {
    let models = app.gateway.models(&caller.sign_in.credential).await?;
    Ok(Json(json!({ "object": "list", "data": models })))
}

async fn features(State(app): State<App>, _member: Member) -> Json<Value> {
    let mut features = json!({ "reasoning": {} });
    if app.folder.contains(&crate::FolderBatch::Read) {
        features["folder"] = json!(
            app.folder
                .iter()
                .filter(|batch| match batch {
                    crate::FolderBatch::Move =>
                        app.folder.contains(&crate::FolderBatch::Edit)
                            && app.folder.contains(&crate::FolderBatch::Create),
                    crate::FolderBatch::Edit => app.folder.contains(&crate::FolderBatch::Create),
                    _ => true,
                })
                .collect::<Vec<_>>()
        );
    }
    if app.documents {
        features["documents"] = json!({});
    }
    if app.limited_runs {
        features["limit"] = json!({ "maxSeconds": LIMIT_SECONDS, "maxBytes": LIMIT_BYTES });
    }
    if let Some(search) = &app.search {
        features["search"] =
            json!({ "provider": PROVIDER, "perDay": search.per_day(), "links": search.links() });
        if search.research_steps() > 0 {
            features["research"] = json!({
                "stepsPerDay": search.research_steps(),
                "maxSteps": research::STEPS,
            });
        }
    }
    if app.computers.is_some() {
        features["workspace"] = json!({ "maxFileBytes": FILE_LIMIT, "maxFiles": RUN_FILES });
    }
    if let Some(model) = &app.transcription_model {
        features["transcription"] = json!({
            "model": model,
            "maxBytes": RECORDING_LIMIT,
            "maxSeconds": RECORDING_SECONDS,
        });
    }
    if let Some(page) = &app.share_page {
        features["shares"] = shares::feature(page);
    }
    if let Some(push) = &app.push {
        features["push"] = json!({ "web": { "key": push.public_key() } });
    }
    Json(features)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PushIn {
    web: WebPushIn,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WebPushIn {
    address: String,
}

async fn keep_push(
    State(app): State<App>,
    member: Member,
    Params(id): Params<Uuid>,
    Body(body): Body<PushIn>,
) -> Result<StatusCode> {
    let push = app.push.as_ref().ok_or(ErrorKind::NotFound)?;
    let address = push.address(&body.web.address);
    let device = PushAddress {
        id,
        address: address.ok_or(ErrorKind::InvalidRequest)?.into(),
    };
    let verifier = member.secret.verifier();
    store::keep_push(&app.database.requests, member.vault.id, &verifier, &device).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Also where nothing is offered any more.
async fn forget_push(
    State(app): State<App>,
    member: Member,
    Params(device): Params<Uuid>,
) -> Result<StatusCode> {
    store::forget_push(&app.database.requests, member.vault.id, device).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TranscriptionQuery {
    language: Option<String>,
}

async fn transcribe(
    State(app): State<App>,
    member: Member,
    Asked(query): Asked<TranscriptionQuery>,
    headers: HeaderMap,
    Content(recording): Content,
) -> Result<Json<Transcript>> {
    let model = app.transcription_model.as_deref();
    let model = model.ok_or(ErrorKind::NotFound)?;
    let content_type = headers.get(header::CONTENT_TYPE);
    let content_type = content_type.and_then(|value| value.to_str().ok());
    let form = Form::new(
        model,
        content_type.unwrap_or_default(),
        query.language.as_deref(),
        recording,
    )?;
    let credential = &member.sign_in.credential;
    let transcript = transcription::transcribe(&app.gateway, credential, form, member.turn).await?;
    Ok(Json(transcript))
}

async fn gateway_report(
    State(app): State<App>,
    _member: Member,
    Params(digest): Params<String>,
) -> Result<Json<ProvenReport>> {
    let report = app.gateway.report(&digest);
    Ok(Json(report.ok_or(ErrorKind::NotFound)?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RotateKey {
    #[serde(with = "hex::serde")]
    access_verifier: [u8; 32],
    wraps: Vec<KeyWrap>,
    chat_keys: HashMap<Uuid, WrappedKey>,
}

#[derive(Deserialize)]
#[serde(transparent)]
struct WrappedKey(#[serde(deserialize_with = "wrapped_key")] Vec<u8>);

async fn rotate_key(
    State(app): State<App>,
    member: Member,
    Params(version): Params<i32>,
    Body(body): Body<RotateKey>,
) -> Result<StatusCode> {
    let chat_keys = body.chat_keys.into_iter();
    let chat_keys = chat_keys.map(|(chat, key)| (chat, key.0)).collect();
    body.wraps.iter().try_for_each(check_wrap)?;
    let mut writer = Writer::begin(&app.database.requests, member.vault.id).await?;
    writer
        .rotate_key(
            version,
            &member.secret,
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
    let mut writer = Writer::begin(&app.database.requests, member.vault.id).await?;
    writer.add_wrap(version, &wrap).await?;
    writer.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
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
    let mut writer = Writer::begin(&app.database.requests, member.vault.id).await?;
    writer
        .remove_wrap(version, id, &body.removal_secret)
        .await?;
    writer.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ChangesQuery {
    #[serde(default)]
    after: i64,
    #[serde(default)]
    wait: u64,
    chat: Option<Uuid>,
    #[serde(default)]
    summaries: bool,
    #[serde(default)]
    whole: bool,
}

async fn changes(
    State(app): State<App>,
    mut member: Member,
    Asked(query): Asked<ChangesQuery>,
    headers: HeaderMap,
) -> Result<Json<Changes>> {
    // Only what comes now: one that waits may be from a device that has gone since.
    if headers.get(IN_FRONT).is_some_and(|yes| yes == "?1") {
        push::look(&app, member.vault.id).await;
    }
    let filter = ChangesFilter {
        chat: query.chat,
        summaries: query.summaries,
        whole: query.whole,
    };
    let until = tokio::time::Instant::now() + Duration::from_secs(query.wait.min(WAIT_LIMIT));
    // Listen before looking, so that no change falls in between.
    let mut changed = app.changed.subscribe();
    loop {
        let room = |bytes| member.asker.make_room(&app, bytes);
        let found = store::changes(
            &app.database.requests,
            member.vault.id,
            query.after,
            filter,
            room,
        )
        .await?;
        let none = found.chats.is_empty() && found.records.is_empty();
        if !none || tokio::time::Instant::now() >= until {
            return Ok(Json(found));
        }
        drop(found);
        member.turn = None;
        let _ = tokio::time::timeout_at(until, async {
            loop {
                match changed.recv().await {
                    Ok(vault) if vault != member.vault.id => {}
                    // Something may have been missed: look.
                    Ok(_) | Err(RecvError::Lagged(_)) => return,
                    Err(RecvError::Closed) => std::future::pending().await,
                }
            }
        })
        .await;
        member.turn = Some(member.allowance.turn().await?);
    }
}

async fn inventory(State(app): State<App>, member: Member) -> Result<Json<Value>> {
    // For as many chats as there can be.
    member.asker.make_room(&app, store::CHATS as usize * 192)?;
    let chats = store::inventory(&app.database.requests, member.vault.id).await?;
    Ok(Json(json!({ "chats": chats })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RemovedQuery {
    before: Option<i64>,
}

async fn removed(
    State(app): State<App>,
    member: Member,
    Asked(query): Asked<RemovedQuery>,
) -> Result<Json<Removed>> {
    member.asker.make_room(&app, REMOVED_ROOM)?;
    let requests = &app.database.requests;
    let removed = store::removed(requests, member.vault.id, query.before).await?;
    Ok(Json(removed))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BringBack {
    chat: Uuid,
    /// Only these images and files of a chat that is there.
    blobs: Option<Vec<Uuid>>,
}

async fn bring_back(
    State(app): State<App>,
    member: Member,
    Body(back): Body<BringBack>,
) -> Result<StatusCode> {
    let mut writer = Writer::begin(&app.database.requests, member.vault.id).await?;
    match back.blobs {
        Some(blobs) if blobs.len() > ERASED_BLOBS => return Err(ErrorKind::TooLarge.into()),
        Some(blobs) => writer.bring_back_blobs(back.chat, &blobs).await?,
        None => writer.bring_back(back.chat).await?,
    }
    writer.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn create_chat(
    State(app): State<App>,
    member: Member,
    Params(chat): Params<Uuid>,
    Body(key): Body<ChatKeyIn>,
) -> Result<StatusCode> {
    let mut writer = Writer::begin(&app.database.requests, member.vault.id).await?;
    writer
        .create_chat(chat, &key.wrapped_key, key.key_version)
        .await?;
    writer.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// What the user was shown before they confirmed.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Shown {
    state: i64,
}

async fn delete_chat(
    State(app): State<App>,
    member: Member,
    Params(chat): Params<Uuid>,
    Asked(shown): Asked<Shown>,
) -> Result<StatusCode> {
    let requests = &app.database.requests;
    let mut writer = Writer::begin(requests, member.vault.id).await?;
    writer.delete_shown(chat, shown.state).await?;
    writer.commit().await?;
    clear_deleted(&app, member.vault.id).await
}

/// A chat that a device put into the bin, or took out of it.
#[derive(Serialize)]
struct Moved {
    /// Its state before. So the device knows that nothing else came in between.
    before: i64,
    #[serde(flatten)]
    chat: Chat,
}

async fn bin_chat(
    State(app): State<App>,
    member: Member,
    Params(chat): Params<Uuid>,
) -> Result<Json<Moved>> {
    let mut writer = Writer::begin(&app.database.requests, member.vault.id).await?;
    let before = writer.chat(chat).await?.seq;
    let chat = writer.bin_chat(chat).await?;
    writer.commit().await?;
    // Its links are over.
    store::remove_deleted(&app.database.requests, member.vault.id).await?;
    Ok(Json(Moved { before, chat }))
}

async fn restore_chat(
    State(app): State<App>,
    member: Member,
    Params(chat): Params<Uuid>,
) -> Result<Json<Moved>> {
    let mut writer = Writer::begin(&app.database.requests, member.vault.id).await?;
    let before = writer.chat(chat).await?.seq;
    let chat = writer.restore_chat(chat).await?;
    writer.commit().await?;
    Ok(Json(Moved { before, chat }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DeleteDates {
    chats: Vec<NewDeleteDate>,
}

async fn set_delete_dates(
    State(app): State<App>,
    member: Member,
    Body(body): Body<DeleteDates>,
) -> Result<Json<Value>> {
    if body.chats.len() > DELETE_DATES {
        return Err(ErrorKind::TooLarge.into());
    }
    let mut writer = Writer::begin(&app.database.requests, member.vault.id).await?;
    let dates = writer.dates_that_fit(body.chats).await?;
    let chats = writer.set_delete_dates(&dates).await?;
    writer.commit().await?;
    Ok(Json(json!({ "chats": chats })))
}

async fn erase(
    State(app): State<App>,
    member: Member,
    Params(chat): Params<Uuid>,
    Body(erasure): Body<Erasure>,
) -> Result<StatusCode> {
    if erasure.messages.is_empty() {
        return Err(ErrorKind::InvalidRequest.into());
    }
    if erasure.messages.len() > ERASED_MESSAGES
        || erasure.compactions.len() > ERASED_COMPACTIONS
        || erasure.blobs.len() > ERASED_BLOBS
    {
        return Err(ErrorKind::TooLarge.into());
    }
    let requests = &app.database.requests;
    let mut writer = Writer::begin(requests, member.vault.id).await?;
    writer.erase(chat, &erasure).await?;
    writer.commit().await?;
    clear_deleted(&app, member.vault.id).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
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
) -> Result<Json<store::Written>> {
    let mut writer = Writer::begin(&app.database.requests, member.vault.id).await?;
    let step = writer
        .write_record(chat, record, body.revision, &body.ciphertext)
        .await?;
    writer.commit().await?;
    Ok(Json(step))
}

async fn write_blob(
    State(app): State<App>,
    member: Member,
    Params((chat, blob)): Params<(Uuid, Uuid)>,
    Content(body): Content,
) -> Result<StatusCode> {
    let mut writer = Writer::begin(&app.database.requests, member.vault.id).await?;
    writer.write_blob(chat, blob, &body).await?;
    writer.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn read_blob(
    State(app): State<App>,
    member: Member,
    Params((chat, blob)): Params<(Uuid, Uuid)>,
    headers: HeaderMap,
) -> Result<Response> {
    let padded = headers.get(ACCEPT_PADDING).is_some_and(|yes| yes == "?1");
    let sent = |bytes| if padded { sizes::bucket(bytes) } else { bytes };
    let room = |bytes| member.asker.make_room(&app, sent(bytes));
    let requests = &app.database.requests;
    let mut content = store::read_blob(requests, member.vault.id, chat, blob, room).await?;
    let size = padded.then_some([(CONTENT_SIZE, content.len())]);
    content.resize(sent(content.len()), 0);
    let content_type = [(header::CONTENT_TYPE, "application/octet-stream")];
    Ok((content_type, size, content).into_response())
}

async fn delete_blob(
    State(app): State<App>,
    member: Member,
    Params((chat, blob)): Params<(Uuid, Uuid)>,
) -> Result<StatusCode> {
    let mut writer = Writer::begin(&app.database.requests, member.vault.id).await?;
    writer.delete_blob(chat, blob).await?;
    writer.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn shares(State(app): State<App>, member: Member) -> Result<Json<Value>> {
    let shares = store::shares(&app.database.requests, member.vault.id).await?;
    Ok(Json(json!({ "shares": shares })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewShareQuery {
    chat: Uuid,
    #[serde(with = "hex::serde")]
    sealed_link: Vec<u8>,
    #[serde(with = "time::serde::rfc3339")]
    expires_at: OffsetDateTime,
    read_to: i64,
}

async fn create_share(
    State(app): State<App>,
    member: Member,
    Params(id): Params<Uuid>,
    Asked(query): Asked<NewShareQuery>,
    Content(ciphertext): Content,
) -> Result<StatusCode> {
    if app.share_page.is_none() {
        return Err(ErrorKind::NotFound.into());
    }
    let mut writer = Writer::begin(&app.database.requests, member.vault.id).await?;
    let new = NewShare {
        id,
        chat: query.chat,
        sealed_link: &query.sealed_link,
        expires_at: query.expires_at,
        read_to: query.read_to,
        ciphertext: &ciphertext,
    };
    writer.create_share(new).await?;
    writer.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn end_share(
    State(app): State<App>,
    member: Member,
    Params(id): Params<Uuid>,
) -> Result<StatusCode> {
    end(&app, &member, Some(id)).await
}

async fn end_shares(State(app): State<App>, member: Member) -> Result<StatusCode> {
    end(&app, &member, None).await
}

async fn end(app: &App, member: &Member, id: Option<Uuid>) -> Result<StatusCode> {
    let requests = &app.database.requests;
    let mut writer = Writer::begin(requests, member.vault.id).await?;
    writer.end_shares(id).await?;
    writer.commit().await?;
    store::remove_deleted(requests, member.vault.id).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn active_runs(State(app): State<App>, member: Member) -> Result<Json<Value>> {
    let runs = store::active_runs(&app.database.requests, member.vault.id).await?;
    Ok(Json(json!({ "runs": runs })))
}

async fn start_run(
    State(app): State<App>,
    member: Member,
    Params(id): Params<Uuid>,
    Content(body): Content,
) -> Result<Response> {
    let Member {
        sign_in,
        allowance,
        turn: _turn,
        owner,
        vault,
        ..
    } = member;
    let key = (vault.id, id);
    let started = runs::start(app, sign_in.credential, allowance, owner, key, body).await?;
    Ok(match started {
        Started::Now(run) => (StatusCode::CREATED, Json(run)).into_response(),
        Started::Before(run) => Json(run).into_response(),
    })
}

async fn run(
    State(app): State<App>,
    member: Member,
    Params(id): Params<Uuid>,
) -> Result<Json<Run>> {
    let run = store::find_run(&app.database.requests, member.vault.id, id)
        .await?
        .ok_or(ErrorKind::NotFound)?;
    Ok(Json(run))
}

/// Stores what a message brings for the computer, before its run starts.
async fn write_run_file(
    State(app): State<App>,
    member: Member,
    Params((run, file)): Params<(Uuid, Uuid)>,
    Content(body): Content,
) -> Result<StatusCode> {
    if app.computers.is_none() {
        return Err(ErrorKind::InvalidRequest.into());
    }
    runs::check_id(run)?;
    let mut writer = Writer::begin(&app.database.requests, member.vault.id).await?;
    writer.write_run_file(run, file, &body).await?;
    writer.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn cancel_run(
    State(app): State<App>,
    member: Member,
    Params(id): Params<Uuid>,
) -> Result<Json<Run>> {
    let run = runs::cancel(&app, &member.owner, member.vault.id, id).await?;
    Ok(Json(run))
}

async fn folder_step(
    State(app): State<App>,
    member: Member,
    Params(id): Params<Uuid>,
    Body(ask): Body<crate::folder::Ask>,
) -> Result<Json<Value>> {
    let vault = member.vault.id;
    let run = app.registry.get_as(&member.owner, (vault, id))?;
    // Never dispatch on an expired lease, even before the next renewal tick.
    let stored = store::find_run(&app.database.requests, vault, id)
        .await?
        .filter(|run| run.state == store::RunState::Running)
        .ok_or(ErrorKind::NotFound)?;
    let run = run.ok_or_else(|| runs::not_here(&app, stored))?;
    let folder = run.folder.as_ref().ok_or(ErrorKind::NotFound)?;
    Ok(Json(folder.exchange(&run, ask)?))
}

async fn steer_run(
    State(app): State<App>,
    member: Member,
    Params(id): Params<Uuid>,
    Body(steer): Body<Steer>,
) -> Result<StatusCode> {
    runs::steer(&app, &member.owner, member.vault.id, id, steer).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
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
    let key = (member.vault.id, id);
    // Another instance may have deleted the chat a moment ago.
    if app.registry.get(key).is_some() {
        runs::drop_deleted(&app, &[key]).await?;
    }
    if let Some(active) = app.registry.get_as(&member.owner, key)? {
        let follower = app.registry.follow(&active)?;
        let events = events(active, follower, query.after);
        return Ok(event_stream(body::Body::from_stream(events)));
    }
    let run = store::find_run(&app.database.requests, member.vault.id, id)
        .await?
        .ok_or(ErrorKind::NotFound)?;
    let Some(state) = run.state.end() else {
        return Err(runs::not_here(&app, run));
    };
    let revision = store::reply_revision(&app.database.requests, member.vault.id, &run).await?;
    let error = run.error.map(ErrorKind::from_name);
    let end = event_text(&RunEvent {
        cursor: query.after + 1,
        at: now_ms(),
        event: end_event(state, error.map(Into::into), revision),
    });
    Ok(event_stream(sizes::fill_events(end).into()))
}

fn event_stream(body: body::Body) -> Response {
    let headers = [
        (header::CONTENT_TYPE, answer::EVENTS),
        (header::CACHE_CONTROL, HeaderValue::from_static("no-cache")),
    ];
    (headers, body).into_response()
}

fn events(
    run: Arc<ActiveRun>,
    follower: Follower,
    after: usize,
) -> impl Stream<Item = Result<Bytes, Infallible>> {
    async_stream::stream! {
        let _follower = follower;
        let mut opening = VecDeque::from(run.log.borrow().open(after));
        let mut cursor = after;
        let mut clock = tokio::time::interval(TICK);
        clock.set_missed_tick_behavior(MissedTickBehavior::Delay);
        loop {
            clock.tick().await;
            let mut piece = Vec::new();
            let over = loop {
                let next = {
                    let log = run.log.borrow();
                    // The reader may have been slow, and the chat deleted since.
                    match opening.pop_front().filter(|_| !log.gone()) {
                        Some(event) => Step::Event(event),
                        None => log.next(cursor),
                    }
                };
                match next {
                    Step::Event(event) => {
                        cursor = event.cursor;
                        piece.extend(event_text(&event));
                        if piece.len() >= PIECE {
                            yield Ok(sizes::fill_events(std::mem::take(&mut piece)));
                        }
                    }
                    Step::Wait => break false,
                    Step::Lost | Step::Over => break true,
                    Step::Gone => {
                        let event = end_event(EndState::Stopped, None, None);
                        let cursor = cursor + 1;
                        piece.extend(event_text(&RunEvent { cursor, at: now_ms(), event }));
                        break true;
                    }
                }
            };
            yield Ok(sizes::fill_events(piece));
            if over {
                return;
            }
        }
    }
}

/// A server-sent event. JSON has no line breaks.
fn event_text(event: &RunEvent) -> Vec<u8> {
    let data = serde_json::to_string(event).expect("an event serializes");
    format!("id: {}\ndata: {data}\n\n", event.cursor).into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Timing;
    use crate::reply::{Event, Found, ReplyLog, Source};
    use crate::store::{NewRun, RunKind, RunState};
    use futures_util::StreamExt;
    use http_body_util::BodyExt;
    use sqlx::PgPool;

    fn text(text: &str) -> Event {
        Event::Text { text: text.into() }
    }

    /// A search with so many results of a usual length.
    fn sources(count: usize) -> Event {
        let source = |n| Source {
            n,
            url: format!("https://example.com/{}", "a".repeat(60)),
            title: "t".repeat(60),
            published: Some("2025-12-29T00:00:00Z".into()),
        };
        let found = Found::Sources((1..=count).map(source).collect());
        Event::Sources {
            found,
            results: Vec::new(),
        }
    }

    /// When a follower gets each piece, and how long it is. Each event comes after
    /// such a pause, in milliseconds. The run ends after three seconds.
    async fn seen(happens: Vec<(u64, Event)>) -> Vec<(u128, usize)> {
        let registry = crate::registry::Registry::default();
        let allowance = Arc::<Allowance>::default();
        let log = ReplyLog::new(Uuid::nil(), 0, "model".into(), None);
        let room = registry.room(&allowance, 1).unwrap();
        let run = Arc::new(ActiveRun::new(Owner::alice(), allowance, log, room));
        let follower = registry.follow(&run).unwrap();
        let mut stream = Box::pin(events(run.clone(), follower, 0));
        let began = tokio::time::Instant::now();
        let count = happens.len() + 1;
        let writing = async {
            for (pause, event) in happens {
                tokio::time::sleep(Duration::from_millis(pause)).await;
                run.log.send_modify(|log| log.push(1, event));
            }
            tokio::time::sleep_until(began + Duration::from_millis(2950)).await;
            let end = end_event(EndState::Done, None, None);
            run.log.send_modify(|log| log.push(1, end));
        };
        let reading = async {
            let (mut pieces, mut read) = (Vec::new(), 0);
            while let Some(Ok(piece)) = stream.next().await {
                pieces.push((began.elapsed().as_millis(), piece.len()));
                let lines = str::from_utf8(&piece).unwrap().lines();
                read += lines.filter(|line| line.starts_with("data: ")).count();
            }
            assert_eq!(read, count);
            pieces
        };
        tokio::join!(writing, reading).1
    }

    #[tokio::test(start_paused = true)]
    async fn a_stream_shows_neither_words_nor_their_rhythm() {
        let every_tick: Vec<_> = (0..=30).map(|tick| (tick * 100, 1024)).collect();
        assert_eq!(seen(Vec::new()).await, every_tick);
        let short = (0..100).map(|_| (20, text("a "))).collect();
        assert_eq!(seen(short).await, every_tick);
        let long = || (0..20).map(|_| (30, text("incomprehensibilities ")));
        assert_eq!(seen(long().collect()).await, every_tick);
        // A search shows only a coarse step for the list of its results.
        for (results, step) in [(1, 1024), (5, 2048), (7, 2048), (15, 4096)] {
            let search = Event::Search {
                query: "tides".into(),
                shortened: false,
                usage: None,
            };
            let found = [(10, search), (1450, sources(results)), (30, text("Found."))];
            let mut expected = every_tick.clone();
            expected[21].1 = step;
            assert_eq!(seen(long().chain(found).collect()).await, expected);
        }
    }

    #[sqlx::test]
    async fn a_slow_follower_reads_nothing_of_a_chat_deleted_meanwhile(pool: PgPool) {
        let app = App::idle(pool.clone(), Timing::default());
        let vault = store::a_vault(&pool).await;
        let (chat, id) = (Uuid::now_v7(), Uuid::now_v7());
        let mut writer = Writer::begin(&pool, vault).await.unwrap();
        writer.create_chat(chat, b"wrapped", 1).await.unwrap();
        let run = NewRun {
            id,
            kind: RunKind::Reply,
            reply: Some((chat, Uuid::now_v7())),
            instance: "here",
            state: RunState::Done,
            lease_seconds: 0.0,
            limited: false,
        };
        writer.insert_run(run).await.unwrap();
        writer.commit().await.unwrap();

        let mut log = ReplyLog::new(id, 0, "model".into(), None);
        for event in [
            Event::Text {
                // As much as is sent in one piece.
                text: "PLANTED".repeat(PIECE / 7),
            },
            Event::Title {
                title: "PLANTED".into(),
            },
            end_event(EndState::Done, None, None),
        ] {
            log.push(1, event);
        }
        let allowance = Arc::<Allowance>::default();
        let active = Arc::new(ActiveRun::new(
            Owner::alice(),
            allowance.clone(),
            log,
            app.registry.room(&allowance, 1).unwrap(),
        ));
        app.registry.insert((vault, id), active.clone());
        let follower = app.registry.follow(&active).unwrap();
        let mut body = body::Body::from_stream(events(active.clone(), follower, 0));
        let first = body.frame().await.unwrap().unwrap().into_data().unwrap();
        assert!(first.starts_with(b"id: 1"));

        // The registry lets go of the finished run while the follower is slow.
        app.registry.finish((vault, id), &active);
        drop(active);
        app.registry.release((vault, id));
        let mut writer = Writer::begin(&pool, vault).await.unwrap();
        writer.delete_chat(chat).await.unwrap();
        writer.commit().await.unwrap();
        let held = app.registry.held_by(vault);
        runs::drop_deleted(&app, &held).await.unwrap();

        let rest = body.collect().await.unwrap().to_bytes();
        let rest = String::from_utf8(rest.to_vec()).unwrap();
        assert!(!rest.contains("PLANTED"), "{rest}");
        assert!(rest.contains(r#""state":"stopped""#), "{rest}");
        assert!(app.registry.held().is_empty());
    }
}
