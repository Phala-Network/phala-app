/// Why a sign-in, or a request about an account, failed.
#[derive(Clone, Debug, PartialEq, thiserror::Error)]
pub enum Error {
    /// The user can act on it. The app has a text for it.
    #[error("{0:?}")]
    Refused(Reason),
    /// So said the account service, or it could not be asked.
    #[error("{0:?}")]
    Account(Reason),
    /// For the log alone.
    #[error("{0}")]
    Internal(String),
}

/// What an app has a text of its own for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reason {
    AnswerLost,
    AuthorizationInvalid,
    BalanceForbidden,
    BalanceLimited,
    BalanceUnavailable,
    BalanceUseChanged,
    BillingChanged,
    BillingMismatch,
    Conflict,
    CredentialServiceUnavailable,
    Declined,
    DetailsUnavailable,
    DeviceCredentialBroken,
    DeviceDisabled,
    Expired,
    KeyUpdateFailed,
    KeyUpdateRefused,
    KeysPermissionRequired,
    NoSubscription,
    OrganizationRequired,
    /// Phala's refusals of a key for a plan, and its others.
    PhalaDeclined,
    PhalaKeyRefused,
    PhalaNoPlan,
    PhalaPlanKeyLimit,
    PhalaPlanKeysUnavailable,
    PhalaPlanNotOwner,
    PhalaPlanUnknown,
    PhalaPlanUnpaid,
    PhalaPrivateAiOff,
    /// `code` is the two numbers of Phala's `ERR-NN-NNN`, for its support.
    PhalaRejected {
        status: u16,
        code: Option<(u8, u16)>,
    },
    PhalaSignInLimit,
    Rejected {
        status: u16,
    },
    ServiceChanged,
    SetupUnavailable,
    SignInEnded,
    SignInUnavailable,
    SignInUnfinished,
    SubscriptionKeyLimit,
    SubscriptionKeysUnavailable,
    SubscriptionPersonalOnly,
    TimedOut,
    Unavailable,
    Unread,
    WithoutWorkspace,
    WorkspaceChanged,
    WorkspaceMissing,
    KeyNotDeleted,
    WorkspaceUnnamed,
    AccountUnnamed,
    ServerWithoutSubscriptionKeys,
    ServerWithoutBalanceUse,
    InstallationBroken,
    InstallationUnread,
    InstallationNotKept,
}

impl From<String> for Error {
    fn from(detail: String) -> Self {
        Self::Internal(detail)
    }
}

impl From<&str> for Error {
    fn from(detail: &str) -> Self {
        Self::Internal(detail.into())
    }
}
