//! The texts of the service and the app host that the screens show in the
//! user's language. The list below is the only one: the English beside each
//! code is made from it, and `contracts.generated.ts` exports it to the
//! screens, whose locale files translate it.
//!
//! Every such text crosses the API twice: as English, for the CLI and clients
//! without the code, and as an optional [`TextCode`] beside it. A text without
//! a code, or with one the client does not know, shows as its English.

use std::{collections::BTreeMap, fmt, ops::Deref};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// A code and its values as the API carries them. The code is not an enum:
/// a newer service may send one this build does not have.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(optional_fields)]
pub struct TextCode {
    pub code: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    #[ts(as = "Option<BTreeMap<String, String>>")]
    pub values: BTreeMap<String, String>,
}

/// A text for the user: English, and its code when the list has it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Message {
    pub text: String,
    pub code: Option<TextCode>,
}

impl Deref for Message {
    type Target = str;
    fn deref(&self) -> &str {
        &self.text
    }
}

impl fmt::Display for Message {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.text)
    }
}

impl PartialEq<Text> for Message {
    fn eq(&self, text: &Text) -> bool {
        let (code, _, values) = text.clone().parts();
        self.code
            .as_ref()
            .is_some_and(|own| own.code == code && own.values == values)
    }
}

impl From<String> for Message {
    fn from(text: String) -> Self {
        Self { text, code: None }
    }
}

impl From<&str> for Message {
    fn from(text: &str) -> Self {
        text.to_owned().into()
    }
}

/// For the CLI and the logs, which show English.
impl From<Message> for String {
    fn from(message: Message) -> Self {
        message.text
    }
}

impl From<Text> for Message {
    fn from(text: Text) -> Self {
        let (code, english, values) = text.parts();
        Self {
            text: fill(english, &values),
            code: Some(TextCode {
                code: code.into(),
                values,
            }),
        }
    }
}

/// A text of the list or of a locale file with its `%{name}`s filled in.
pub fn fill(text: &str, values: &BTreeMap<String, String>) -> String {
    values.iter().fold(text.to_owned(), |text, (name, value)| {
        text.replace(&format!("%{{{name}}}"), value)
    })
}

/// An optional [`Message`] as two JSON fields: the English under the name it
/// always had, and its code beside it. Both are set by one conversion, so a
/// code never stands beside another text.
macro_rules! message_fields {
    ($($(#[$doc:meta])* $name:ident { $text:ident, $code:ident })*) => {$(
        $(#[$doc])*
        #[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
        #[serde(rename_all = "camelCase")]
        #[ts(optional_fields)]
        pub struct $name {
            #[serde(default, skip_serializing_if = "Option::is_none")]
            $text: Option<String>,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            $code: Option<TextCode>,
        }

        impl $name {
            pub fn message(&self) -> Option<Message> {
                Some(Message { text: self.$text.clone()?, code: self.$code.clone() })
            }
        }

        impl Deref for $name {
            type Target = Option<String>;
            fn deref(&self) -> &Option<String> {
                &self.$text
            }
        }

        impl From<Option<Message>> for $name {
            fn from(message: Option<Message>) -> Self {
                let (text, code) = message.map(|message| (message.text, message.code)).unzip();
                Self { $text: text, $code: code.flatten() }
            }
        }

        impl From<Message> for $name {
            fn from(message: Message) -> Self {
                Some(message).into()
            }
        }

        impl From<Text> for $name {
            fn from(text: Text) -> Self {
                Message::from(text).into()
            }
        }

        impl From<&str> for $name {
            fn from(text: &str) -> Self {
                Message::from(text).into()
            }
        }
    )*};
}

message_fields! {
    ErrorField { error, error_code }
    EndpointErrorField { endpoint_error, endpoint_error_code }
    ProgressField { progress, progress_code }
    AttentionField { attention, attention_code }
}

macro_rules! texts {
    ($($name:ident $({ $($value:ident),+ })? $code:literal $english:literal,)+) => {
        #[derive(Clone, Debug, PartialEq, Eq)]
        pub enum Text {
            $($name $({ $($value: String),+ })?,)+
        }

        impl Text {
            /// Every code with its English.
            pub const ALL: &[(&str, &str)] = &[$(($code, $english)),+];

            fn parts(self) -> (&'static str, &'static str, BTreeMap<String, String>) {
                match self {
                    $(Self::$name $({ $($value),+ })? => (
                        $code,
                        $english,
                        BTreeMap::from([$($((stringify!($value).to_owned(), $value)),+)?]),
                    ),)+
                }
            }

            /// One of each text, whose values are their names.
            #[cfg(test)]
            fn samples() -> Vec<Self> {
                vec![$(Self::$name $({ $($value: stringify!($value).to_owned()),+ })?),+]
            }
        }
    };
}

// A released code keeps its meaning and its values for good: apps of other
// versions translate it. A text that says something else gets a new code, never
// a released one again. The English may be reworded.
texts! {
    // What protection is doing (`crate::protection`).
    Starting "starting" "Starting…",
    Reconnecting "reconnecting" "Reconnecting…",
    RestartRequired "restartRequired" "Restart required",
    ServiceStoppedTitle "serviceStoppedTitle" "Background service stopped",
    LocalApiUnavailable "localApiUnavailable" "Local API unavailable",
    VerifyingConfiguration "verifyingConfiguration" "Verifying configuration…",
    Verifying "verifying" "Verifying…",
    VerificationFailed "verificationFailed" "Verification failed",
    ProtectionInterrupted "protectionInterrupted" "Protection interrupted",
    NotProtected "notProtected" "Not protected",
    ConfigurationVerified "configurationVerified" "Configuration verified",
    ApiKeyNeeded "apiKeyNeeded" "API key needed",
    Protected "protected" "Protected",
    CancelReconnection "cancelReconnection" "Cancel Reconnection",
    CancelVerification "cancelVerification" "Cancel Verification",
    StopProtection "stopProtection" "Stop Protection",
    StartProtection "startProtection" "Start Protection",
    AddProfile "addProfile" "Add Profile…",
    EditProfile "editProfile" "Edit Profile…",
    StartingVerifier "startingVerifier" "Starting the verifier",
    ReadingModels "readingModels" "Reading the verified model list",

    // The background service and its connection.
    ServiceStopped "serviceStopped" "The background service stopped.",
    ServiceUnavailable "serviceUnavailable" "The background service is unavailable.",
    ServiceNotRunning "serviceNotRunning" "Background service is not running. Run phala-ai service start.",
    ServiceAccessDenied "serviceAccessDenied" "Management endpoint access denied. Use the same OS user as the background service.",
    ServiceTimedOut "serviceTimedOut" "Management request timed out; its outcome may be unknown. Check state before retrying.",
    ServiceIncompatible "serviceIncompatible" "Incompatible or invalid management protocol. Update the client and background service together.",
    ServiceOtherBuild "serviceOtherBuild" "A background service of another Phala version is running. Run phala-ai service start to replace it.",
    ServiceOtherInstallation "serviceOtherInstallation" "The running background service belongs to another installation. Update it through its owning package manager.",
    ServiceStarting "serviceStarting" "Background service startup or an update is already in progress.",
    OtherInstance "otherInstance" "Another copy of Phala is running and manages these settings. Make the change there, or close it and try again.",
    AppUpdated "appUpdated" "Phala was updated. Restart it to use the new version.",
    AppClosing "appClosing" "The app is closing; reopen it to make changes.",
    OperationFailed "operationFailed" "The operation could not complete. Check the protection status and supplied configuration before retrying.",
    Busy "busy" "Another operation is in progress. Retry after it completes.",
    ExportBusy "exportBusy" "Another export is in progress.",

    // Protection and the service it verifies.
    SessionInterrupted "sessionInterrupted" "The previous protection session was interrupted. Protection will resume after verification.",
    NetworkUnavailable "networkUnavailable" "Network unavailable. Connect to a network; protection will resume automatically after verification.",
    NetworkUnwatched "networkUnwatched" "Network changes could not be monitored. Reconnect protection manually after changing networks.",
    HostUnreachable { host } "hostUnreachable" "Cannot reach %{host}. Check the endpoint URL and your network connection.",
    HostRefused { host } "hostRefused" "%{host} refused the connection. Check the endpoint URL and port.",
    HostTimedOut { host } "hostTimedOut" "%{host} did not respond in time. Check the endpoint URL and your network connection.",
    HostInsecure { host } "hostInsecure" "A secure connection to %{host} could not be established. Check the endpoint URL.",
    HostNotAci { host } "hostNotAci" "%{host} is not a Confidential AI service: it has no attestation report. Check the endpoint URL.",
    HostUnavailable { host, status } "hostUnavailable" "%{host} is unavailable right now (HTTP %{status}). Try again later.",
    HostStatus { host, status } "hostStatus" "%{host} answered HTTP %{status} instead of an attestation report. Check the endpoint URL.",
    HostResponseTooLarge { host } "hostResponseTooLarge" "%{host} sent an attestation or session document that is too large to verify safely.",
    ProfileVerifying "profileVerifying" "A profile is being verified; try again when it finishes.",
    ProtectionStarting { profile } "protectionStarting" "Protection is starting on %{profile}; try again when it finishes.",
    ProtectionRunning { profile } "protectionRunning" "Protection is running on %{profile}; stop it or switch profiles to restart it on another.",
    ProtectionNeeded "protectionNeeded" "Start protection and wait for verification first",

    // Profiles.
    ProfileToVerify "profileToVerify" "Select or verify the Confidential AI profile before starting",
    ProfileToCreate "profileToCreate" "Create a Confidential AI profile before starting",
    ProfileWithoutCredential "profileWithoutCredential" "Add a credential to the active Confidential AI profile",
    ProfileSwitchWithoutCredential "profileSwitchWithoutCredential" "This profile has no credential. Add one before switching to it while protection is on.",
    ProfileDeletedWhileProtected "profileDeletedWhileProtected" "Stop protection before deleting a profile",
    CredentialDeletedWhileProtected "credentialDeletedWhileProtected" "Stop protection before deleting a profile credential",
    ApiKeyMissing "apiKeyMissing" "Enter an API key",
    ApiKeyMalformed "apiKeyMalformed" "The API key must be a single token without spaces",
    ProfileApiKeyMissing "profileApiKeyMissing" "Enter an API key for this profile",
    ProfileNameInvalid "profileNameInvalid" "This profile name cannot be used. Enter a short name on one line.",
    ProfileSignedOut "profileSignedOut" "This profile is signed out. Sign in again.",
    ProfileGone "profileGone" "This profile no longer exists. Choose another one.",
    ProfileLimit { max } "profileLimit" "You can keep at most %{max} profiles. Delete one that you no longer use, then try again.",
    EndpointNotHttps "endpointNotHttps" "Enter an endpoint URL that starts with https://.",
    EndpointWithCredentials "endpointWithCredentials" "Remove the user name and password from the endpoint URL.",
    EndpointWithQuery "endpointWithQuery" "Remove the “?” or “#” and everything after it from the endpoint URL.",
    ImportFileInvalid "importFileInvalid" "This file cannot be imported. Choose a profile file that was exported from Phala.",
    ImportFileUnreadable "importFileUnreadable" "The file could not be opened. Check that you may read it, then try again.",

    // The addresses the service listens on.
    AddressInUse { address, reason } "addressInUse" "Cannot listen on %{address}: %{reason}",
    LocalApiBlocked { reason } "localApiBlocked" "The Local API is unavailable: %{reason}. Free the port or choose another with `phala-ai settings set local-api.port <port>`.",
    PortInUse { port, address } "portInUse" "Port %{port} is already in use on %{address}",
    PortPrivileged { port } "portPrivileged" "Port %{port} requires elevated privileges; choose another port",
    AddressNotAssigned { address } "addressNotAssigned" "Address %{address} is not assigned to this device",
    WebUiPortTaken { port } "webUiPortTaken" "Web UI port %{port} is used by the Local API; choose another port",
    ClientHostInvalid "clientHostInvalid" "Enter only a host name or an IP address as the client host, without “http://” or a path.",
    WebUiPasswordMissing "webUiPasswordMissing" "No web UI password is saved. Run `phala-ai web-ui password rotate` to create one.",
    WebUiPasswordTooLong { max } "webUiPasswordTooLong" "This password is too long. Use at most %{max} characters.",
    WebUiSessionEnded "webUiSessionEnded" "This web UI session has ended. Sign in again.",
    WebUiSignInFailed "webUiSignInFailed" "Sign-in failed. Check the password and try again.",
    WebUiSignInThrottled "webUiSignInThrottled" "Too many sign-in attempts. Wait a few seconds and try again.",

    // Account sign-in.
    AccountOrganizationRequired "accountOrganizationRequired" "Account: Select an organization on the sign-in page and try again.",
    AccountKeysPermissionRequired "accountKeysPermissionRequired" "Account: Your organization must grant key-management permission before you can sign in.",
    AccountBalanceLimited "accountBalanceLimited" "Account: Balance refresh is temporarily limited. Try again in a minute.",
    AccountBalanceUnavailable "accountBalanceUnavailable" "Account: Balance is temporarily unavailable. Try refreshing later.",
    AccountBalanceForbidden "accountBalanceForbidden" "Account: Your account does not have permission to view this balance.",
    AccountConflict "accountConflict" "Account: Account setup conflicts with an existing account. Contact RedPill support.",
    AccountSetupUnavailable "accountSetupUnavailable" "Account: Account setup is temporarily unavailable. Try signing in again.",
    AccountDeviceDisabled "accountDeviceDisabled" "Account: This device key was disabled. Manage it in RedPill Keys before signing in again.",
    AccountSubscriptionKeysUnavailable "accountSubscriptionKeysUnavailable" "Account: Subscription keys are currently unavailable. Choose Balance to continue.",
    AccountSubscriptionPersonalOnly "accountSubscriptionPersonalOnly" "Account: Subscriptions work only in your personal organization. Choose Balance or switch to your personal organization.",
    AccountNoSubscription "accountNoSubscription" "Account: This account has no active API subscription. Choose Balance or renew your subscription.",
    AccountSubscriptionKeyLimit "accountSubscriptionKeyLimit" "Account: This subscription has reached its key limit. Free a key slot in RedPill Keys or choose Balance.",
    AccountDeviceCredentialBroken "accountDeviceCredentialBroken" "Account: This device credential needs repair in RedPill Keys.",
    AccountAuthorizationInvalid "accountAuthorizationInvalid" "Account: Your authorization is no longer valid. Sign in again.",
    AccountCredentialServiceUnavailable "accountCredentialServiceUnavailable" "Account: The credential service is unavailable. Retry saving; your previous credential is unchanged.",
    AccountUnavailable "accountUnavailable" "Account: This account is unavailable. Contact your organization administrator.",
    AccountSignInUnavailable "accountSignInUnavailable" "Account: Account sign-in is not enabled for this provider.",
    AccountDeclined "accountDeclined" "Account: Authorization was declined.",
    AccountExpired "accountExpired" "Account: The sign-in expired before it finished. Sign in again.",
    AccountAnswerLost "accountAnswerLost" "Account: Phala may have made a key that did not arrive. If there is a new unused key \"private-ai-proxy\" in the Phala console, delete it. Then sign in again.",
    AccountUnread "accountUnread" "Account: Sign-in was approved, but your account could not be read. Sign in again.",
    AccountPhalaDeclined "accountPhalaDeclined" "Account: Phala Cloud did not approve this sign-in. Sign in again; to use a subscription, check your Private AI plan in Phala Cloud first.",
    AccountPhalaKeyRefused "accountPhalaKeyRefused" "Account: Phala Cloud no longer accepts this key. Sign in again.",
    AccountPhalaNoPlan "accountPhalaNoPlan" "Account: This workspace has no active Private AI plan. Sign in again and choose Balance, or renew the plan in Phala Cloud first.",
    AccountPhalaPlanKeyLimit "accountPhalaPlanKeyLimit" "Account: This Private AI plan has reached its key limit. Delete a subscription key in Phala Cloud, then sign in again, or choose Balance.",
    AccountPhalaPlanKeysUnavailable "accountPhalaPlanKeysUnavailable" "Account: New subscription keys are unavailable for this Phala Cloud account. Sign in again and choose Balance, or contact Phala support.",
    AccountPhalaPlanNotOwner "accountPhalaPlanNotOwner" "Account: Only the owner of a personal workspace can use its Private AI plan. Sign in again and choose Balance, or your own personal workspace.",
    AccountPhalaPlanUnknown "accountPhalaPlanUnknown" "Account: Phala Cloud could not check your Private AI plan. Sign in again in a moment.",
    AccountPhalaPlanUnpaid "accountPhalaPlanUnpaid" "Account: The payment for this Private AI plan is not confirmed or is past due. Check the plan in Phala Cloud, then sign in again, or choose Balance.",
    AccountPhalaPrivateAiOff "accountPhalaPrivateAiOff" "Account: Private AI is turned off for this Phala Cloud workspace. Sign in again with another workspace, or contact Phala support.",
    AccountPhalaRejected { status } "accountPhalaRejected" "Account: Phala Cloud rejected the request (HTTP %{status}). Retry, or check Private AI in Phala Cloud.",
    AccountPhalaSignInLimit "accountPhalaSignInLimit" "Account: This workspace has reached Phala Cloud's limit on sign-in attempts for now. Try again later.",
    AccountRejected { status } "accountRejected" "Account: Service rejected the request (HTTP %{status}). Retry or contact support.",
    AccountBusy "accountBusy" "Account: An account operation is in progress. Finish it before signing in again.",
    AccountSignInOpen "accountSignInOpen" "Account: Another sign-in is open. Finish or cancel it in the other window.",
    AccountSignInEnded "accountSignInEnded" "This sign-in has ended. Sign in again.",
    AccountSignInUnfinished "accountSignInUnfinished" "Finish signing in on the page that opened, then try again.",
    AccountServiceChanged "accountServiceChanged" "The provider was changed after you signed in. Sign in again.",
    AccountWorkspaceChanged "accountWorkspaceChanged" "To change the workspace, sign in to RedPill again.",
    AccountBillingChanged "accountBillingChanged" "To change the billing method, sign in to RedPill again.",
    AccountBalanceUseChanged "accountBalanceUseChanged" "To change the use of your balance, sign in to RedPill again.",
    AccountBillingMismatch "accountBillingMismatch" "RedPill did not use the billing method that you chose. Sign in again.",
    AccountWorkspaceMissing "accountWorkspaceMissing" "Choose a workspace, then save again.",
    AccountWithoutWorkspace "accountWithoutWorkspace" "This account has no workspace that you can use. Ask your organization’s administrator for access, then sign in again.",
    AccountTimedOut "accountTimedOut" "The provider did not answer in time. Try again.",
    AccountBillingUnknown "accountBillingUnknown" "Billing cannot be opened for this account yet. Refresh the account, or sign in again.",
    AccountSaveBusy "accountSaveBusy" "Account: Another save is in progress. Wait for it to finish.",
    AccountSaveInterrupted "accountSaveInterrupted" "Account: Save was interrupted. Check the saved profile before retrying.",
    AccountSaveUnknown "accountSaveUnknown" "Account: Save outcome is unavailable. Check the saved profile before retrying.",
    AccountDetailsUnavailable "accountDetailsUnavailable" "Account: Could not refresh account details. Try again, or sign in again.",
    AccountDeviceEnded "accountDeviceEnded" "Account: This device authorization is no longer active. Sign in again.",
    AccountKeyUpdateFailed "accountKeyUpdateFailed" "Account: Credential update failed; retry the operation.",
    AccountKeyUpdateRefused "accountKeyUpdateRefused" "Account: Credential update failed; retry or manage the key in your provider console.",

    // Agents.
    AgentConfigUnreadable "agentConfigUnreadable" "The agent configuration could not be read. Check its file permissions and config location, then retry.",
    AgentConfigNotSaved "agentConfigNotSaved" "The agent settings could not be saved. Check file permissions and available disk space, then retry.",
    AgentConfigLocked "agentConfigLocked" "The agent configuration transaction could not start. Check write permissions on the app data directory and retry.",
    AgentRecordUnavailable "agentRecordUnavailable" "The agent connection record could not be read or secured. Check the app data directory permissions; do not delete the record because it contains recovery information.",
    AgentCredentialNotStored "agentCredentialNotStored" "The agent credential could not be backed up or restored. Check that local-state.json in the app data directory is valid and writable, then retry.",
    AgentNotRestored "agentNotRestored" "Agent configuration restoration is incomplete. Stop protection, check file permissions and local-state.json in the app data directory, then retry disconnecting.",
    AgentHelperMissing "agentHelperMissing" "The credential helper is missing or invalid in this installation, so agents cannot be connected",
    AgentNoModels "agentNoModels" "This profile has no models confirmed available on the agent's API. Choose another profile and retry.",
    AgentModelIncompatible "agentModelIncompatible" "The selected model is unavailable on this agent's API for the current profile. Choose a supported model in the agent and retry.",
    AgentSettingsChanged "agentSettingsChanged" "The agent settings changed while applying this connection. Try again.",
    AgentNotReady "agentNotReady" "The agent connection is not ready. Check protection and the selected profile, then retry.",
    AgentFailed "agentFailed" "The agent operation could not complete. Check the protection status and agent configuration, then retry.",
    AgentFolderMissing "agentFolderMissing" "The agent's configuration folder was not found; its configuration stays restored until the agent is set up again",
    AgentRestoreIncomplete "agentRestoreIncomplete" "Configuration restoration is incomplete; retry stopping protection",
    AgentDisconnectIncomplete "agentDisconnectIncomplete" "Disconnect did not complete; this agent's access is disabled until Disconnect is retried",
    AgentConnectionDisabled "agentConnectionDisabled" "This connection is disabled; Disconnect to restore your config",
    AgentProviderSwitched "agentProviderSwitched" "Claude Code's provider switch changed outside the app. Access is paused. Reconnect to restore Phala routing.",
    AgentConnectionOutdated "agentConnectionOutdated" "The configuration settings changed or this connection uses an outdated credential helper path or command. Disconnect, then Connect again to update it.",
    AgentMigrationNeeded "agentMigrationNeeded" "Legacy Claude Code provider-switch settings require migration; reconnecting will remove them and preserve their originals.",
    AgentRoutingChanged "agentRoutingChanged" "The gateway endpoint or authentication settings changed outside the app. Access is paused. Reconnect this agent in the app, then restart its CLI to reload the configuration.",
    AgentAccessRevoked "agentAccessRevoked" "This agent's access is revoked; retry Disconnect to restore its config",
    AgentEntryUnprotected "agentEntryUnprotected" "An OpenClaw agent entry selects another provider, so that agent is not routed through Phala. Choose a private-ai-proxy model for the entry.",
    AgentModelUnprotected "agentModelUnprotected" "OpenCode's selected model uses another provider, so this agent is not routed through Phala. Choose a private-ai-proxy model to use the connection.",
    AgentModelUnavailable { model } "agentModelUnavailable" "`%{model}` is not available from the current profile. Choose an available model in the agent; the connection does not need to be recreated.",
    AgentConfigChanged "agentConfigChanged" "Configuration changed outside the app; reconnect to apply it again",
    AgentsNotUpdated "agentsNotUpdated" "Agent reconciliation could not complete; stop protection and retry",
    AgentHomeNeeded "agentHomeNeeded" "Phala cannot use your Home folder. Allow access to it on the Agents page, then try again.",

    // Updates and files.
    UpdateBusy "updateBusy" "An update is already being installed.",
    UpdateNotInstalled "updateNotInstalled" "No newer version was installed. Check for updates again.",
    UpdateCheckFailed "updateCheckFailed" "Could not check for updates. Try again later.",
    UpdateInstallationChanged "updateInstallationChanged" "The installation changed. Check for updates again.",
    UpdateNotDownloaded "updateNotDownloaded" "Cannot download the update. Check your connection and retry.",
    UpdateNotVerified "updateNotVerified" "The update could not be verified.",
    UpdateInstallFailed "updateInstallFailed" "Cannot install the verified update.",
    FileNotSaved "fileNotSaved" "Could not save the file. Check that the folder is writable.",
    PageNotOpened "pageNotOpened" "Cannot open the page in your browser",
    NotificationSettingsManual "notificationSettingsManual" "Open Notifications in your desktop environment's settings.",
    RunsInBackground "runsInBackground" "Phala now runs in the background so protection survives restarts; turn off in Settings.",
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    #[test]
    fn every_text_has_its_own_code_and_shows_all_its_values() {
        let samples = Text::samples();
        let codes: BTreeSet<_> = Text::ALL.iter().map(|(code, _)| code).collect();
        assert_eq!(codes.len(), samples.len());
        for sample in samples {
            let (code, english, values) = sample.clone().parts();
            assert_eq!(english.matches("%{").count(), values.len(), "{code}");
            assert!(!Message::from(sample).text.contains("%{"), "{code}");
        }
    }

    #[test]
    fn a_field_keeps_its_english_beside_an_optional_code() {
        let port = Text::PortPrivileged { port: "80".into() };
        let field = ErrorField::from(port);
        let json = serde_json::json!({
            "error": "Port 80 requires elevated privileges; choose another port",
            "errorCode": { "code": "portPrivileged", "values": { "port": "80" } },
        });
        assert_eq!(serde_json::to_value(&field).unwrap(), json);
        assert_eq!(serde_json::from_value::<ErrorField>(json).unwrap(), field);

        // An older service sends no code; a newer one may send an unknown one.
        let old: ErrorField = serde_json::from_str(r#"{"error":"Old"}"#).unwrap();
        assert_eq!(old, ErrorField::from("Old"));
        let newer = r#"{"error":"New","errorCode":{"code":"notYetKnown"}}"#;
        let field: ErrorField = serde_json::from_str(newer).unwrap();
        assert_eq!(serde_json::to_string(&field).unwrap(), newer);
    }
}
