//! What the owner may ask for. Everything but the claim needs their secret.

use std::time::Duration;

use aci_protocol::identity::{attestation_statement, report_data, report_data_slot};
use axum::body::Body;
use axum::extract::rejection::{BytesRejection, JsonRejection, QueryRejection};
use axum::extract::{DefaultBodyLimit, FromRequest, FromRequestParts, Query, Request, State};
use axum::http::{StatusCode, header};
use axum::middleware::{Next, from_fn_with_state};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use bytes::Bytes;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::time::timeout;

use crate::App;
use crate::work;

pub const FILE_LIMIT: usize = 10 * 1024 * 1024;
const REQUEST_LIMIT: usize = 512 * 1024;
const LONGEST_COMMAND: u64 = 600;
/// For a claim to arrive. Strangers send some, and have few connections.
const CLAIM_TIME: Duration = Duration::from_secs(10);

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("the request is not understood")]
    Invalid,
    #[error("the owner's secret is needed")]
    Unauthorized,
    #[error("this computer has another owner")]
    Claimed,
    #[error("the workspace is not empty")]
    NotEmpty,
    #[error("too large")]
    TooLarge,
    /// In the words of the program that tried.
    #[error("{0}")]
    Refused(String),
    #[error("this computer failed")]
    Failed,
}

pub type Result<T> = std::result::Result<T, Error>;

impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        tracing::error!(%error, "this computer failed");
        Self::Failed
    }
}

impl From<JsonRejection> for Error {
    fn from(_: JsonRejection) -> Self {
        Self::Invalid
    }
}

impl From<QueryRejection> for Error {
    fn from(_: QueryRejection) -> Self {
        Self::Invalid
    }
}

impl From<BytesRejection> for Error {
    fn from(rejection: BytesRejection) -> Self {
        match rejection.status() {
            StatusCode::PAYLOAD_TOO_LARGE => Self::TooLarge,
            _ => Self::Invalid,
        }
    }
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let (status, kind) = match self {
            Self::Invalid => (StatusCode::BAD_REQUEST, "invalidRequest"),
            Self::Unauthorized => (StatusCode::UNAUTHORIZED, "unauthorized"),
            Self::Claimed => (StatusCode::CONFLICT, "claimed"),
            Self::NotEmpty => (StatusCode::CONFLICT, "notEmpty"),
            Self::TooLarge => (StatusCode::PAYLOAD_TOO_LARGE, "tooLarge"),
            Self::Refused(_) => (StatusCode::UNPROCESSABLE_ENTITY, "refused"),
            Self::Failed => (StatusCode::INTERNAL_SERVER_ERROR, "failed"),
        };
        let body = json!({ "error": { "kind": kind, "message": self.to_string() } });
        (status, Json(body)).into_response()
    }
}

pub fn router(app: App) -> Router {
    let owned = Router::new()
        .route("/v1/commands", post(run_command))
        .route("/v1/files", get(read_file).put(write_file).post(add_file))
        .route("/v1/workspace", get(save).put(load))
        .route("/v1/claim", delete(end).get(wake))
        .route_layer(from_fn_with_state(app.clone(), only_owner));
    Router::new()
        .route("/v1/claim", post(claim))
        .merge(owned)
        .layer(DefaultBodyLimit::max(REQUEST_LIMIT))
        .with_state(app)
}

async fn only_owner(State(app): State<App>, request: Request, next: Next) -> Result<Response> {
    let secret = request.headers().get(header::AUTHORIZATION);
    let secret = secret.and_then(|value| value.as_bytes().strip_prefix(b"Bearer "));
    let shown = Sha256::digest(secret.ok_or(Error::Unauthorized)?);
    let owner = app.owner.lock().await.ok_or(Error::Unauthorized)?;
    if !bool::from(shown.as_slice().ct_eq(&owner)) {
        return Err(Error::Unauthorized);
    }
    app.touch();
    Ok(next.run(request).await)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Claim {
    /// The SHA-256 of the owner's secret.
    #[serde(with = "hex::serde")]
    owner: [u8; 32],
    nonce: String,
}

/// The first who asks becomes the owner. The same owner may ask again, for a new
/// proof.
async fn claim(State(app): State<App>, request: Request) -> Result<Json<Value>> {
    let claim = timeout(CLAIM_TIME, Json::from_request(request, &())).await;
    let Json(Claim { owner, nonce }) = claim.map_err(|_| Error::Invalid)??;
    let statement = attestation_statement(&app.keyset_digest, Some(&nonce));
    let statement = statement.map_err(|_| Error::Invalid)?;
    // It goes on if the caller leaves: the log must never have an owner that this
    // program does not know.
    let claiming = tokio::spawn(async move {
        let mut owned = app.owner.lock().await;
        if app.end.is_cancelled() {
            return Err(Error::Failed);
        }
        match *owned {
            Some(first) if first != owner => return Err(Error::Claimed),
            Some(_) => {}
            None => {
                if let Err(error) = app.chip.write_owner(&owner).await {
                    tracing::error!(%error, "the owner may or may not be in the log");
                    app.end.cancel();
                    return Err(Error::Failed);
                }
                *owned = Some(owner);
                // Not for another claim: the log tells everybody the owner's name.
                app.touch();
            }
        }
        let slot = report_data_slot(report_data(&statement));
        let attestation = app.chip.attest(slot).await.map_err(|error| {
            tracing::error!(%error, "no proof");
            Error::Failed
        })?;
        Ok(Json(json!({
            "keyset": app.keyset,
            "attestation": attestation,
            "app_compose": app.chip.compose(),
        })))
    });
    claiming.await.map_err(|_| Error::Failed)?
}

/// The owner is still there, and asks for nothing.
async fn wake() -> StatusCode {
    StatusCode::NO_CONTENT
}

async fn end(State(app): State<App>) -> StatusCode {
    app.end.cancel();
    StatusCode::NO_CONTENT
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CommandIn {
    command: String,
    timeout_seconds: u64,
}

async fn run_command(
    State(app): State<App>,
    command: std::result::Result<Json<CommandIn>, JsonRejection>,
) -> Result<Response> {
    let Json(CommandIn {
        command,
        timeout_seconds,
    }) = command?;
    // An argument of a program cannot hold a zero byte.
    if !(1..=LONGEST_COMMAND).contains(&timeout_seconds) || command.contains('\0') {
        return Err(Error::Invalid);
    }
    let lines = work::run_command(app, command, timeout_seconds);
    Ok(([(header::CONTENT_TYPE, "application/x-ndjson")], lines).into_response())
}

/// A file's path, from `/workspace` on.
struct FilePath(String);

impl<S: Send + Sync> FromRequestParts<S> for FilePath {
    type Rejection = Error;

    async fn from_request_parts(parts: &mut axum::http::request::Parts, state: &S) -> Result<Self> {
        #[derive(Deserialize)]
        struct Named {
            path: String,
        }
        let Query(Named { path }) = Query::from_request_parts(parts, state).await?;
        if path.is_empty() || path.contains('\0') {
            return Err(Error::Invalid);
        }
        Ok(Self(path))
    }
}

async fn read_file(State(app): State<App>, FilePath(path): FilePath) -> Result<Bytes> {
    work::read_file(app, path).await
}

async fn write_file(
    State(app): State<App>,
    FilePath(path): FilePath,
    request: Request,
) -> Result<StatusCode> {
    work::write_file(app, path, content(request).await?).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn add_file(
    State(app): State<App>,
    FilePath(path): FilePath,
    request: Request,
) -> Result<Json<Value>> {
    let path = work::add_file(app, path, content(request).await?).await?;
    Ok(Json(json!({ "path": path })))
}

async fn content(mut request: Request) -> Result<Bytes> {
    DefaultBodyLimit::max(FILE_LIMIT).apply(&mut request);
    Ok(Bytes::from_request(request, &()).await?)
}

async fn save(State(app): State<App>) -> Body {
    work::save(app)
}

async fn load(State(app): State<App>, archive: Request) -> Result<StatusCode> {
    work::load(app, archive.into_body()).await?;
    Ok(StatusCode::NO_CONTENT)
}
