//! Operation errors inside the service. An error authored for the caller
//! carries its API code; any other failure keeps its detail for the state and
//! the service log, and callers receive only `operation_failed` (Docker
//! `errdefs.System`, gRPC `INTERNAL`).

use desktop_core::contracts::AppState;
use desktop_core::protocol::{self, ErrorCode};
use desktop_core::text::{Message, Text};

/// It displays as the message the state and the service log show.
#[derive(Clone, Debug, PartialEq, thiserror::Error)]
pub enum Error {
    /// Authored for the caller, answered as it is.
    #[error("{0}")]
    Api(protocol::Error),
    /// Its detail never leaves the service.
    #[error("{0}")]
    Internal(Message),
}

impl Error {
    /// A refusal that the user can act on. Only a text of the list says why;
    /// any other detail stays inside. The kind is `operation_failed` either
    /// way, as in the releases that hid these reasons: scripts read it.
    pub fn refused(message: impl Into<Message>) -> Self {
        let message = message.into();
        if message.code.is_some() {
            Self::Api(protocol::Error::new(ErrorCode::OperationFailed, message))
        } else {
            Self::Internal(message)
        }
    }

    pub fn invalid_state(message: impl Into<Message>) -> Self {
        Self::Api(protocol::Error::invalid_state(message))
    }

    /// An account operation failed; the message says why, without provider details.
    pub fn account(message: impl Into<Message>) -> Self {
        Self::Api(protocol::Error::account(message))
    }

    /// Another operation holds what this one needs.
    pub fn busy() -> Self {
        Self::Api(protocol::Error::busy())
    }

    /// A verification is still settling; the change can follow once it ends.
    pub fn verifying(state: &AppState) -> Self {
        let message = if state.configuration_verification {
            Text::ProfileVerifying
        } else {
            Text::ProtectionStarting {
                profile: active_profile_name(state),
            }
        };
        Self::Api(protocol::Error::new(ErrorCode::Busy, message))
    }

    /// Protection already runs; starting it again would change nothing.
    pub fn already_running(state: &AppState) -> Self {
        Self::invalid_state(Text::ProtectionRunning {
            profile: active_profile_name(state),
        })
    }

    /// The app is closing and accepts no further changes.
    pub fn closing() -> Self {
        Self::Api(protocol::Error::new(ErrorCode::Busy, Text::AppClosing))
    }

    pub fn code(&self) -> ErrorCode {
        match self {
            Self::Api(error) => error.code,
            Self::Internal(_) => ErrorCode::OperationFailed,
        }
    }
}

fn active_profile_name(state: &AppState) -> String {
    state
        .profiles
        .iter()
        .find(|profile| profile.id == state.active_profile_id)
        .map_or("the active profile", |profile| profile.name.as_str())
        .to_owned()
}

impl From<String> for Error {
    fn from(detail: String) -> Self {
        Self::Internal(detail.into())
    }
}

impl From<&str> for Error {
    fn from(detail: &str) -> Self {
        Self::Internal(detail.into())
    }
}

impl From<Message> for Error {
    fn from(detail: Message) -> Self {
        Self::Internal(detail)
    }
}

impl From<Text> for Error {
    fn from(detail: Text) -> Self {
        Self::Internal(detail.into())
    }
}

impl From<Error> for Message {
    fn from(error: Error) -> Self {
        match error {
            Error::Api(error) => error.into(),
            Error::Internal(detail) => detail,
        }
    }
}

impl From<protocol::Error> for Error {
    fn from(error: protocol::Error) -> Self {
        Self::Api(error)
    }
}

impl From<account_login::Error> for Error {
    fn from(error: account_login::Error) -> Self {
        match error {
            account_login::Error::Api(error) => Self::Api(error),
            account_login::Error::Internal(detail) => Self::Internal(detail),
        }
    }
}

impl From<agent_bridge::agents::AgentError> for Error {
    fn from(error: agent_bridge::agents::AgentError) -> Self {
        Self::Api(error.into())
    }
}

impl From<Error> for protocol::Error {
    fn from(error: Error) -> Self {
        match error {
            Error::Api(error) => error,
            Error::Internal(_) => protocol::Error::internal(),
        }
    }
}
