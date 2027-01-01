//! What the desktop says and keeps for the shared sign-in (`account-login`).

use account_login::{Error, Reason};
use desktop_core::{
    private_fs,
    text::{Message, Text},
};
use sha2::{Digest, Sha256};
use uuid::Uuid;

/// The app's name at Phala.
pub(crate) const PHALA_NAME: &str = "private-ai-proxy";
/// RedPill gives the same key again for the same installation. No profile can have this ID,
/// so none shares its key with the chat, and ends it.
#[cfg(feature = "chat")]
pub(crate) const CHAT_INSTALLATION: &str = "the chat";

impl From<Error> for crate::Error {
    fn from(error: Error) -> Self {
        match error {
            Error::Refused(reason) => Self::refused(message(reason)),
            Error::Account(reason) => Self::account(message(reason)),
            Error::Internal(detail) => Self::Internal(detail.into()),
        }
    }
}

fn message(reason: Reason) -> Message {
    let text = match reason {
        Reason::AnswerLost => Text::AccountAnswerLost,
        Reason::AuthorizationInvalid => Text::AccountAuthorizationInvalid,
        Reason::BalanceForbidden => Text::AccountBalanceForbidden,
        Reason::BalanceLimited => Text::AccountBalanceLimited,
        Reason::BalanceUnavailable => Text::AccountBalanceUnavailable,
        Reason::BalanceUseChanged => Text::AccountBalanceUseChanged,
        Reason::BillingChanged => Text::AccountBillingChanged,
        Reason::BillingMismatch => Text::AccountBillingMismatch,
        Reason::Conflict => Text::AccountConflict,
        Reason::CredentialServiceUnavailable => Text::AccountCredentialServiceUnavailable,
        Reason::Declined => Text::AccountDeclined,
        Reason::DetailsUnavailable => Text::AccountDetailsUnavailable,
        Reason::DeviceCredentialBroken => Text::AccountDeviceCredentialBroken,
        Reason::DeviceDisabled => Text::AccountDeviceDisabled,
        Reason::Expired => Text::AccountExpired,
        Reason::KeyUpdateFailed => Text::AccountKeyUpdateFailed,
        Reason::KeyUpdateRefused => Text::AccountKeyUpdateRefused,
        Reason::KeysPermissionRequired => Text::AccountKeysPermissionRequired,
        Reason::NoSubscription => Text::AccountNoSubscription,
        Reason::OrganizationRequired => Text::AccountOrganizationRequired,
        Reason::PhalaDeclined => Text::AccountPhalaDeclined,
        Reason::PhalaKeyRefused => Text::AccountPhalaKeyRefused,
        Reason::PhalaNoPlan => Text::AccountPhalaNoPlan,
        Reason::PhalaPlanKeyLimit => Text::AccountPhalaPlanKeyLimit,
        Reason::PhalaPlanKeysUnavailable => Text::AccountPhalaPlanKeysUnavailable,
        Reason::PhalaPlanNotOwner => Text::AccountPhalaPlanNotOwner,
        Reason::PhalaPlanUnknown => Text::AccountPhalaPlanUnknown,
        Reason::PhalaPlanUnpaid => Text::AccountPhalaPlanUnpaid,
        Reason::PhalaPrivateAiOff => Text::AccountPhalaPrivateAiOff,
        Reason::PhalaSignInLimit => Text::AccountPhalaSignInLimit,
        Reason::PhalaRejected { status, code } => Text::AccountPhalaRejected {
            status: match code {
                Some((area, number)) => format!("{status}, ERR-{area:02}-{number:03}"),
                None => status.to_string(),
            },
        },
        Reason::Rejected { status } => Text::AccountRejected {
            status: status.to_string(),
        },
        Reason::ServiceChanged => Text::AccountServiceChanged,
        Reason::SetupUnavailable => Text::AccountSetupUnavailable,
        Reason::SignInEnded => Text::AccountSignInEnded,
        Reason::SignInUnavailable => Text::AccountSignInUnavailable,
        Reason::SignInUnfinished => Text::AccountSignInUnfinished,
        Reason::SubscriptionKeyLimit => Text::AccountSubscriptionKeyLimit,
        Reason::SubscriptionKeysUnavailable => Text::AccountSubscriptionKeysUnavailable,
        Reason::SubscriptionPersonalOnly => Text::AccountSubscriptionPersonalOnly,
        Reason::TimedOut => Text::AccountTimedOut,
        Reason::Unavailable => Text::AccountUnavailable,
        Reason::Unread => Text::AccountUnread,
        Reason::WithoutWorkspace => Text::AccountWithoutWorkspace,
        Reason::WorkspaceChanged => Text::AccountWorkspaceChanged,
        Reason::WorkspaceMissing => Text::AccountWorkspaceMissing,
        Reason::KeyNotDeleted => return "Account: The key could not be deleted.".into(),
        Reason::WorkspaceUnnamed => return "Account: Missing workspace identity".into(),
        Reason::AccountUnnamed => return "Account: Missing account identity".into(),
        Reason::ServerWithoutSubscriptionKeys => return "Account: This RedPill server does not support subscription keys.".into(),
        Reason::ServerWithoutBalanceUse => return "Account: This RedPill server does not support balance use on subscription keys.".into(),
        Reason::InstallationBroken => return "Account: Device identity needs repair.".into(),
        Reason::InstallationUnread => return "Account: Cannot read device identity.".into(),
        Reason::InstallationNotKept => return "Account: Cannot save device identity.".into(),
    };
    text.into()
}

pub(crate) fn installation_id(profile_id: &str) -> Result<Uuid, Error> {
    // Profile IDs are already random and persist with the credential. Deriving a
    // UUID mixes the profile with the local installation identity.
    let data = desktop_core::paths::app_data_dir()?;
    let path = data.join("installation-id");
    let device = match private_fs::read_private_text(&path) {
        Ok(Some(value)) => {
            Uuid::parse_str(value.trim()).map_err(|_| Error::Account(Reason::InstallationBroken))?
        }
        Ok(None) => {
            let id = Uuid::new_v4();
            // Owner-only and complete or absent, never over an existing identity.
            private_fs::publish(&path, private_fs::Publish::NoClobber, |file| {
                std::io::Write::write_all(file, id.to_string().as_bytes())
            })
            .map_err(|_| Error::Account(Reason::InstallationNotKept))?;
            id
        }
        Err(_) => return Err(Error::Account(Reason::InstallationUnread)),
    };
    let hash = Sha256::digest(format!("{device}:{profile_id}").as_bytes());
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&hash[..16]);
    Ok(Uuid::from_bytes(bytes))
}

#[cfg(test)]
mod tests {
    use desktop_core::protocol::{Error, ErrorCode};

    use super::*;

    #[test]
    fn account_errors_name_what_the_user_can_do() {
        for (reason, message) in [
            (Reason::OrganizationRequired, "Select an organization on the sign-in page and try again."),
            (Reason::KeysPermissionRequired, "Your organization must grant key-management permission before you can sign in."),
            (Reason::BalanceLimited, "Balance refresh is temporarily limited. Try again in a minute."),
            (Reason::BalanceUnavailable, "Balance is temporarily unavailable. Try refreshing later."),
            (Reason::BalanceForbidden, "Your account does not have permission to view this balance."),
            (Reason::Conflict, "Account setup conflicts with an existing account. Contact RedPill support."),
            (Reason::SetupUnavailable, "Account setup is temporarily unavailable. Try signing in again."),
            (Reason::DeviceDisabled, "This device key was disabled. Manage it in RedPill Keys before signing in again."),
            (Reason::SubscriptionPersonalOnly, "Subscriptions work only in your personal organization. Choose Balance or switch to your personal organization."),
            (Reason::DeviceCredentialBroken, "This device credential needs repair in RedPill Keys."),
            (Reason::AuthorizationInvalid, "Your authorization is no longer valid. Sign in again."),
            (Reason::CredentialServiceUnavailable, "The credential service is unavailable. Retry saving; your previous credential is unchanged."),
            (Reason::Unavailable, "This account is unavailable. Contact your organization administrator."),
            (Reason::SignInUnavailable, "Account sign-in is not enabled for this provider."),
            (Reason::Declined, "Authorization was declined."),
            (Reason::Expired, "The sign-in expired before it finished. Sign in again."),
            (Reason::PhalaDeclined, "Phala Cloud did not approve this sign-in. Sign in again; to use a subscription, check your Private AI plan in Phala Cloud first."),
            (Reason::PhalaKeyRefused, "Phala Cloud no longer accepts this key. Sign in again."),
            (Reason::PhalaNoPlan, "This workspace has no active Private AI plan. Sign in again and choose Balance, or renew the plan in Phala Cloud first."),
            (Reason::PhalaPlanKeyLimit, "This Private AI plan has reached its key limit. Delete a subscription key in Phala Cloud, then sign in again, or choose Balance."),
            (Reason::PhalaPlanKeysUnavailable, "New subscription keys are unavailable for this Phala Cloud account. Sign in again and choose Balance, or contact Phala support."),
            (Reason::PhalaPlanNotOwner, "Only the owner of a personal workspace can use its Private AI plan. Sign in again and choose Balance, or your own personal workspace."),
            (Reason::PhalaPlanUnknown, "Phala Cloud could not check your Private AI plan. Sign in again in a moment."),
            (Reason::PhalaPlanUnpaid, "The payment for this Private AI plan is not confirmed or is past due. Check the plan in Phala Cloud, then sign in again, or choose Balance."),
            (Reason::PhalaPrivateAiOff, "Private AI is turned off for this Phala Cloud workspace. Sign in again with another workspace, or contact Phala support."),
            (Reason::PhalaSignInLimit, "This workspace has reached Phala Cloud's limit on sign-in attempts for now. Try again later."),
            (Reason::PhalaRejected { status: 403, code: None }, "Phala Cloud rejected the request (HTTP 403). Retry, or check Private AI in Phala Cloud."),
            (Reason::PhalaRejected { status: 400, code: Some((5, 1)) }, "Phala Cloud rejected the request (HTTP 400, ERR-05-001). Retry, or check Private AI in Phala Cloud."),
            (Reason::Rejected { status: 400 }, "Service rejected the request (HTTP 400). Retry or contact support."),
        ] {
            let error = Error::from(crate::Error::from(account_login::Error::Account(reason)));
            assert_eq!(error.code, ErrorCode::AccountError, "{reason:?}");
            assert_eq!(error.message, format!("Account: {message}"));
            assert!(error.message_code.is_some(), "{reason:?}");
        }
    }

    #[cfg(feature = "chat")]
    #[test]
    fn no_profile_can_have_the_installation_of_the_chat() {
        use desktop_core::config::validate_profile_id;
        assert!(validate_profile_id("chat").is_ok());
        assert!(validate_profile_id(CHAT_INSTALLATION).is_err());
    }
}
