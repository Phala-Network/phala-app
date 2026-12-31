use desktop_core::{
    protocol::{self, ErrorCode},
    text::Message,
};

/// Why a sign-in, or a request about an account, failed.
#[derive(Clone, Debug, PartialEq, thiserror::Error)]
pub enum Error {
    /// Authored for the user.
    #[error("{0}")]
    Api(protocol::Error),
    /// Its detail is for the log alone.
    #[error("{0}")]
    Internal(Message),
}

impl Error {
    /// A refusal that the user can act on. Only a text of the list says why.
    pub fn refused(message: impl Into<Message>) -> Self {
        let message = message.into();
        if message.code.is_some() {
            Self::Api(protocol::Error::new(ErrorCode::OperationFailed, message))
        } else {
            Self::Internal(message)
        }
    }

    /// The message says why, without the provider's details.
    pub fn account(message: impl Into<Message>) -> Self {
        Self::Api(protocol::Error::account(message))
    }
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

impl From<Error> for protocol::Error {
    fn from(error: Error) -> Self {
        match error {
            Error::Api(error) => error,
            Error::Internal(_) => protocol::Error::internal(),
        }
    }
}
