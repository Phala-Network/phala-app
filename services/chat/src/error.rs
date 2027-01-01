//! What the service answers when it refuses. Texts are fixed: they never repeat
//! what a request, a database or the gateway said.

use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use crate::store::{Inventory, Record, Restored, Run};

pub type Result<T, E = Error> = std::result::Result<T, E>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ErrorKind {
    Unauthorized,
    AccountUnsupported,
    NotInvited,
    Forbidden,
    Locked,
    VaultDeleted,
    NotFound,
    InvalidRequest,
    Conflict,
    Binned,
    TooLarge,
    StorageFull,
    Quota,
    RateLimit,
    /// The steps of research of today are used up.
    ResearchLimit,
    /// A research read no page, so there is nothing to report.
    NothingFound,
    Busy,
    WrongInstance,
    Resync,
    ContextTooLong,
    ModelUnavailable,
    ReasoningUnsupported,
    Verification,
    Timeout,
    Service,
}

impl ErrorKind {
    pub fn message(self) -> &'static str {
        match self {
            Self::Unauthorized => "Sign in again.",
            Self::AccountUnsupported => "Chat is not available for this account yet.",
            Self::NotInvited => "Chat is open to invited people only for now.",
            Self::Forbidden => "This is not allowed.",
            Self::Locked => "Unlock your chats first.",
            Self::VaultDeleted => "These chats were deleted.",
            Self::NotFound => "This does not exist.",
            Self::InvalidRequest => "The request is not valid.",
            Self::Conflict => "Something newer is stored.",
            Self::Binned => "This is in the bin.",
            Self::TooLarge => "This is too large.",
            Self::StorageFull => "The vault's storage is full.",
            Self::Quota => "The credit is used up.",
            Self::RateLimit => "Too many requests.",
            Self::ResearchLimit => "The research of today is used up.",
            Self::NothingFound => "Nothing was found that could be read.",
            Self::Busy => "Another reply is still being written.",
            Self::WrongInstance => "Another instance holds this run.",
            Self::Resync => "Read all changes again.",
            Self::ContextTooLong => "The conversation is too long for this model.",
            Self::ModelUnavailable => "This model is not available.",
            Self::ReasoningUnsupported => "This model does not offer this thinking setting.",
            Self::Verification => "The model's hardware could not be verified.",
            Self::Timeout => "The reply took too long.",
            Self::Service => "The service could not answer.",
        }
    }

    fn status(self) -> StatusCode {
        match self {
            Self::Unauthorized => StatusCode::UNAUTHORIZED,
            Self::AccountUnsupported | Self::NotInvited | Self::Forbidden | Self::Locked => {
                StatusCode::FORBIDDEN
            }
            Self::NotFound => StatusCode::NOT_FOUND,
            Self::InvalidRequest
            | Self::ContextTooLong
            | Self::ModelUnavailable
            | Self::ReasoningUnsupported
            | Self::NothingFound => StatusCode::BAD_REQUEST,
            Self::Conflict | Self::Binned | Self::Busy => StatusCode::CONFLICT,
            Self::TooLarge | Self::StorageFull => StatusCode::PAYLOAD_TOO_LARGE,
            Self::Quota => StatusCode::PAYMENT_REQUIRED,
            Self::RateLimit | Self::ResearchLimit => StatusCode::TOO_MANY_REQUESTS,
            Self::WrongInstance => StatusCode::MISDIRECTED_REQUEST,
            Self::Resync | Self::VaultDeleted => StatusCode::GONE,
            Self::Verification => StatusCode::BAD_GATEWAY,
            Self::Timeout => StatusCode::GATEWAY_TIMEOUT,
            Self::Service => StatusCode::SERVICE_UNAVAILABLE,
        }
    }

    /// Its name in the API and in the database.
    pub fn name(self) -> String {
        match serde_json::to_value(self) {
            Ok(serde_json::Value::String(name)) => name,
            _ => unreachable!("a unit variant is a string"),
        }
    }

    pub fn from_name(name: String) -> Self {
        serde_json::from_value(name.into()).unwrap_or(Self::Service)
    }
}

#[derive(Debug, thiserror::Error)]
#[error("{}", kind.message())]
pub struct Error {
    pub kind: ErrorKind,
    /// Seconds.
    pub retry_after: Option<u64>,
    /// The run a refusal is about.
    pub run: Option<Box<Run>>,
    /// The stored record a write did not know.
    pub current: Option<Box<Record>>,
    /// The vault that was deleted.
    pub vault: Option<Uuid>,
    /// How the chat is now, if it is not as the request says.
    pub chat: Option<Box<Inventory>>,
    /// The older state of the vault that was restored since the device read it.
    pub restored: Option<Box<Restored>>,
}

impl From<ErrorKind> for Error {
    fn from(kind: ErrorKind) -> Self {
        Self {
            kind,
            retry_after: None,
            run: None,
            current: None,
            vault: None,
            chat: None,
            restored: None,
        }
    }
}

impl Error {
    pub fn retry_after(mut self, seconds: u64) -> Self {
        self.retry_after = Some(seconds);
        self
    }

    pub fn about(mut self, run: Run) -> Self {
        self.run = Some(Box::new(run));
        self
    }
}

impl From<sqlx::Error> for Error {
    fn from(error: sqlx::Error) -> Self {
        // Only the class: a message could name what was stored.
        let code = error.as_database_error().and_then(|error| error.code());
        tracing::error!(code = code.as_deref().unwrap_or("connection"), "database");
        Self::from(ErrorKind::Service).retry_after(5)
    }
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let mut body = json!({
            "error": { "kind": self.kind, "message": self.kind.message() },
        });
        if let Some(seconds) = self.retry_after {
            body["error"]["retry_after"] = seconds.into();
        }
        if let Some(run) = self.run {
            body["run"] = json!(run);
        }
        if let Some(current) = self.current {
            body["current"] = json!(current);
        }
        if let Some(vault) = self.vault {
            body["vault"] = json!(vault);
        }
        if let Some(chat) = self.chat {
            body["chat"] = json!(chat);
        }
        if let Some(restored) = self.restored {
            body["restored"] = json!(restored);
        }
        (self.kind.status(), Json(body)).into_response()
    }
}
