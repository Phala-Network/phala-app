use std::fmt;

use desktop_core::{
    protocol::{Error, ErrorCode},
    text::{Message, Text},
};

/// Only authored, credential-free diagnostics cross the management boundary.
#[derive(Clone, Debug)]
pub enum AgentError {
    ConfigurationRead,
    InvalidConfiguration(String),
    ConfigurationConflict(String),
    AuthenticationConflict(String),
    CredentialStore,
    ConfigurationWrite,
    ConfigurationLock,
    RecordUnavailable,
    RestorationFailed,
    HelperUnavailable,
    MetadataUnavailable(String),
    NoCompatibleModels,
    IncompatibleModel,
    RevisionConflict,
    InvalidState,
    Internal,
}

impl AgentError {
    pub fn code(&self) -> ErrorCode {
        match self {
            Self::ConfigurationRead => ErrorCode::ConfigurationReadFailed,
            Self::InvalidConfiguration(_) => ErrorCode::InvalidConfiguration,
            Self::ConfigurationConflict(_) => ErrorCode::ConfigurationConflict,
            Self::AuthenticationConflict(_) => ErrorCode::AuthenticationConflict,
            Self::CredentialStore => ErrorCode::CredentialStoreUnavailable,
            Self::ConfigurationWrite => ErrorCode::ConfigurationWriteFailed,
            Self::ConfigurationLock => ErrorCode::ConfigurationLockFailed,
            Self::RecordUnavailable => ErrorCode::ConnectionRecordUnavailable,
            Self::RestorationFailed => ErrorCode::ConfigurationRestoreFailed,
            Self::HelperUnavailable => ErrorCode::HelperUnavailable,
            Self::MetadataUnavailable(_) => ErrorCode::CodexMetadataUnavailable,
            Self::NoCompatibleModels => ErrorCode::NoCompatibleModels,
            Self::IncompatibleModel => ErrorCode::IncompatibleModel,
            Self::RevisionConflict => ErrorCode::RevisionConflict,
            Self::InvalidState => ErrorCode::InvalidState,
            Self::Internal => ErrorCode::OperationFailed,
        }
    }
}

impl AgentError {
    pub fn message(&self) -> Message {
        match self {
            Self::ConfigurationRead => Text::AgentConfigUnreadable,
            Self::InvalidConfiguration(message)
            | Self::ConfigurationConflict(message)
            | Self::AuthenticationConflict(message)
            | Self::MetadataUnavailable(message) => return message.as_str().into(),
            Self::ConfigurationWrite => Text::AgentConfigNotSaved,
            Self::ConfigurationLock => Text::AgentConfigLocked,
            Self::RecordUnavailable => Text::AgentRecordUnavailable,
            Self::CredentialStore => Text::AgentCredentialNotStored,
            Self::RestorationFailed => Text::AgentNotRestored,
            Self::HelperUnavailable => Text::AgentHelperMissing,
            Self::NoCompatibleModels => Text::AgentNoModels,
            Self::IncompatibleModel => Text::AgentModelIncompatible,
            Self::RevisionConflict => Text::AgentSettingsChanged,
            Self::InvalidState => Text::AgentNotReady,
            Self::Internal => Text::AgentFailed,
        }
        .into()
    }
}

impl fmt::Display for AgentError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.message().fmt(f)
    }
}

impl std::error::Error for AgentError {}

impl From<desktop_core::lock::ApplyLockError> for AgentError {
    fn from(_: desktop_core::lock::ApplyLockError) -> Self {
        Self::ConfigurationLock
    }
}

impl From<AgentError> for Error {
    fn from(error: AgentError) -> Self {
        Self::new(error.code(), error.message())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_failures_keep_actionable_causes_without_internal_details() {
        for (error, code) in [
            (AgentError::NoCompatibleModels, "no_compatible_models"),
            (AgentError::IncompatibleModel, "incompatible_model"),
            (AgentError::ConfigurationRead, "configuration_read_failed"),
            (AgentError::ConfigurationWrite, "configuration_write_failed"),
            (AgentError::Internal, "operation_failed"),
        ] {
            let public = Error::from(error);
            assert_eq!(serde_json::to_value(public.code).unwrap(), code);
            assert!(!public.message.contains("PRIVATE_OS_DETAIL"));
            assert!(!public.message.contains("sk-hidden"));
        }
        let diagnostic = "The app-owned Codex model catalog is invalid. Reinstall Phala.";
        assert_eq!(
            Error::from(AgentError::MetadataUnavailable(diagnostic.to_string())).message,
            diagnostic
        );
    }
}
