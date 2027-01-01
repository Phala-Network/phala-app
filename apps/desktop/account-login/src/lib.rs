//! Sign-in to Phala and RedPill, their keys and balances. Only what the user sees of
//! a sign-in leaves the native side.
mod billing;
mod error;
mod http;
mod phala;
mod redpill;
pub mod short;
#[cfg(test)]
use billing::*;
pub use billing::{account_balance, account_details};
pub use error::{Error, Reason};
use http::*;
pub use phala::GIVING_UP;
use phala::*;
pub use redpill::transition_credential;
use redpill::*;

use std::{
    sync::{Arc, OnceLock},
    time::{Duration, SystemTime},
};

use oauth2::StandardDeviceAuthorizationResponse;
use reqwest::{header::HeaderMap, Client, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::{
    task::JoinHandle,
    time::{timeout, Instant},
};
use tokio_util::sync::CancellationToken;
use url::Url;
use uuid::Uuid;

use account_types::{
    endpoint, is_api_key, subscription_reset_at, AccountBalance, AccountFunding, AccountImages,
    AccountLoginDetails, AccountScope, AccountWorkspace, ConfidentialProfileInput,
    LoginPresentation, ProfileAuth, ServiceProvider,
};

const REDPILL_CLIENT_ID: &str = "cGrHCOWG3S91oa0A";
const ISSUER: &str = "https://clerk.redpill.ai";
/// Where Clerk's device authorization sends the user to enter the code.
const VERIFICATION_ORIGIN: &str = "https://accounts.redpill.ai";
const KEY_URL: &str = "https://service.redpill.ai/api/oauth/key";
const ACCOUNT_URL: &str = "https://service.redpill.ai/api/oauth/account";
pub const PHALA_API: &str = "https://cloud-api.phala.com";
/// Where Phala sends the user to approve the sign-in.
const PHALA_PAGE: &str = "https://cloud.phala.com";
const LOGIN_TIMEOUT: Duration = Duration::from_secs(900);

#[derive(Clone)]
pub struct Credential {
    pub key: String,
    pub auth: ProfileAuth,
}

pub enum Authorization {
    Inference(Credential),
    Redpill {
        access_token: String,
        details: AccountLoginDetails,
    },
}

impl Authorization {
    fn details(&self) -> AccountLoginDetails {
        match self {
            Self::Inference(key) => AccountLoginDetails {
                auth: key.auth.clone(),
                workspaces: Vec::new(),
            },
            Self::Redpill { details, .. } => details.clone(),
        }
    }

    async fn issue(
        &self,
        profile: &ConfidentialProfileInput,
        installation: impl FnOnce() -> Result<Uuid, Error>,
        workspace_id: Option<i64>,
        funding: Option<AccountFunding>,
        overflow_to_credits: Option<bool>,
    ) -> Result<Credential, Error> {
        match self {
            Self::Inference(key) => {
                if profile.provider == ServiceProvider::Redpill {
                    let (saved_workspace, saved_funding, saved_overflow) = match &key.auth {
                        ProfileAuth::OAuth {
                            scope,
                            funding,
                            overflow_to_credits,
                            ..
                        } => (
                            scope.as_ref().and_then(|scope| scope.workspace_id),
                            *funding,
                            *overflow_to_credits,
                        ),
                        _ => (None, None, None),
                    };
                    if saved_workspace != workspace_id {
                        return Err(Error::Refused(Reason::WorkspaceChanged));
                    }
                    if funding.is_some_and(|funding| {
                        funding != saved_funding.unwrap_or(AccountFunding::Credits)
                    }) {
                        return Err(Error::Refused(Reason::BillingChanged));
                    }
                    if overflow_to_credits
                        .is_some_and(|overflow| overflow != saved_overflow.unwrap_or(false))
                    {
                        return Err(Error::Refused(Reason::BalanceUseChanged));
                    }
                }
                Ok(key.clone())
            }
            Self::Redpill {
                access_token,
                details,
            } => {
                let selected = workspace_id
                    .filter(|id| details.workspaces.iter().any(|w| w.id == *id))
                    .ok_or(Error::Refused(Reason::WorkspaceMissing))?;
                let client = client()?;
                let request = KeyRequest {
                    installation_id: installation()?.to_string(),
                    name: &profile.name,
                    workspace_id: selected,
                    funding,
                    overflow_to_credits,
                };
                let result = issue_redpill_key(&client, KEY_URL, access_token, request).await?;
                if result.get("workspace_id").and_then(Value::as_i64) != Some(selected) {
                    return Err("Unexpected workspace in the account response".into());
                }
                let organization = string(&result, "account_name")?;
                Ok(Credential {
                    key: api_key(&result, "api_key")?,
                    auth: ProfileAuth::OAuth {
                        account_id: string(&result, "account_id")?,
                        account_name: match &details.auth {
                            ProfileAuth::OAuth { account_name, .. } => account_name.clone(),
                            _ => None,
                        },
                        images: match &details.auth {
                            ProfileAuth::OAuth { images, .. } => images.clone(),
                            _ => None,
                        },
                        scope: Some(Box::new(AccountScope {
                            organization_id: match &details.auth {
                                ProfileAuth::OAuth { scope, .. } => {
                                    scope.as_ref().and_then(|s| s.organization_id.clone())
                                }
                                _ => None,
                            },
                            organization_slug: match &details.auth {
                                ProfileAuth::OAuth { scope, .. } => {
                                    scope.as_ref().and_then(|s| s.organization_slug.clone())
                                }
                                _ => None,
                            },
                            organization: Some(organization),
                            workspace: Some(string(&result, "workspace_name")?),
                            workspace_slug: None,
                            workspace_id: Some(selected),
                        })),
                        funding: issued_funding(&result, funding)?,
                        overflow_to_credits,
                    },
                })
            }
        }
    }

    fn balance_secret(&self) -> &str {
        match self {
            Self::Inference(credential) => &credential.key,
            Self::Redpill { access_token, .. } => access_token,
        }
    }
}

enum LoginState {
    Authorizing(JoinHandle<Result<Authorization, Error>>),
    Authorized(Box<Authorization>),
    Failed(Error),
}

impl Drop for LoginState {
    fn drop(&mut self) {
        if let Self::Authorizing(task) = self {
            task.abort();
        }
    }
}

/// What is known of a sign-in of Phala while it goes on: what comes after the key can fail.
#[derive(Clone, Default)]
struct Making {
    key: Arc<OnceLock<String>>,
    pair: Arc<OnceLock<short::Pair>>,
    short: bool,
    /// Asks no more, or once where an answer was lost. A request on its way still gets its
    /// answer, which can be the key.
    stop: CancellationToken,
    /// An app that ended has asked before.
    again: bool,
    /// All pauses together.
    #[cfg(test)]
    paused: Arc<std::sync::Mutex<Duration>>,
    /// A test counts the pauses and waits for none. A paused clock would also move while a
    /// request is on its way, and end it.
    #[cfg(test)]
    only_counted: bool,
}

const CANCELLED: &str = "The sign-in was cancelled.";

impl Making {
    async fn pause(&self, pause: Duration) -> Result<(), Error> {
        let wait = pause;
        #[cfg(test)]
        let wait = if self.only_counted {
            Duration::ZERO
        } else {
            wait
        };
        tokio::select! {
            biased;
            () = self.stop.cancelled() => Err(CANCELLED.into()),
            () = tokio::time::sleep(wait) => {
                #[cfg(test)]
                {
                    *self.paused.lock().unwrap() += pause;
                }
                Ok(())
            }
        }
    }
}

pub struct PendingLogin {
    pub presentation: LoginPresentation,
    profile: ConfidentialProfileInput,
    state: LoginState,
    deadline: Instant,
    saved: bool,
    making: Making,
    /// The API of the Phala that the sign-in is at.
    pub phala: String,
}

impl PendingLogin {
    pub fn new(
        presentation: LoginPresentation,
        profile: ConfidentialProfileInput,
        worker: JoinHandle<Result<Authorization, Error>>,
    ) -> Self {
        Self {
            presentation,
            profile,
            state: LoginState::Authorizing(worker),
            deadline: Instant::now() + LOGIN_TIMEOUT,
            saved: false,
            making: Making::default(),
            phala: phala_at().0.into(),
        }
    }

    pub fn is_active(&self) -> bool {
        self.deadline > Instant::now() && !matches!(self.state, LoginState::Failed(_))
    }

    fn validate(&self, id: &str) -> Result<(), Error> {
        if self.presentation.id != id {
            return Err(Error::Refused(Reason::SignInEnded));
        }
        if self.deadline <= Instant::now() {
            return Err(Error::Account(Reason::Expired));
        }
        Ok(())
    }

    async fn resolve(&mut self) -> Result<Option<&mut Authorization>, Error> {
        if let LoginState::Authorizing(task) = &mut self.state {
            if !task.is_finished() {
                return Ok(None);
            }
            self.state = match task.await {
                Ok(Ok(authorization)) => LoginState::Authorized(Box::new(authorization)),
                Ok(Err(error)) => LoginState::Failed(error),
                Err(_) => LoginState::Failed(Error::Refused(Reason::SignInEnded)),
            };
        }
        match &mut self.state {
            LoginState::Authorized(authorization) => Ok(Some(authorization)),
            LoginState::Failed(error) => Err(error.clone()),
            LoginState::Authorizing(_) => Ok(None),
        }
    }

    pub async fn poll(&mut self, id: &str) -> Result<Option<AccountLoginDetails>, Error> {
        self.validate(id)?;
        Ok(self
            .resolve()
            .await?
            .map(|authorization| authorization.details()))
    }

    /// The key for `profile`, whose address is as the settings keep one. RedPill gives the
    /// same key again for the same `installation`, and Phala needs none.
    pub async fn credential(
        &mut self,
        id: &str,
        profile: &ConfidentialProfileInput,
        installation: impl FnOnce() -> Result<Uuid, Error>,
        workspace_id: Option<i64>,
        funding: Option<AccountFunding>,
        overflow_to_credits: Option<bool>,
    ) -> Result<Credential, Error> {
        self.validate(id)?;
        if profile.id != self.profile.id
            || profile.provider != self.profile.provider
            || profile.remote_url != self.profile.remote_url
        {
            return Err(Error::Refused(Reason::ServiceChanged));
        }
        let authorization = self
            .resolve()
            .await?
            .ok_or(Error::Refused(Reason::SignInUnfinished))?;
        if profile.provider == ServiceProvider::Phala && funding.is_some() {
            return Err(
                "Choose the Phala billing method on the Phala Cloud approval page when signing in."
                    .into(),
            );
        }
        if profile.provider != ServiceProvider::Redpill && funding.is_some() {
            return Err("Billing method selection is only available for RedPill".into());
        }
        if overflow_to_credits.is_some() && funding != Some(AccountFunding::Subscription) {
            return Err("Balance use is only available with Subscription billing".into());
        }
        let credential = authorization
            .issue(
                profile,
                installation,
                workspace_id,
                funding,
                overflow_to_credits,
            )
            .await?;
        // Save retries reuse this authorization’s issued key.
        *authorization = Authorization::Inference(credential.clone());
        Ok(credential)
    }

    pub async fn balance_credential(
        &mut self,
        id: &str,
    ) -> Result<(ServiceProvider, String), Error> {
        self.validate(id)?;
        let provider = self.profile.provider;
        let secret = self
            .resolve()
            .await?
            .ok_or(Error::Refused(Reason::SignInUnfinished))?
            .balance_secret()
            .to_owned();
        Ok((provider, secret))
    }

    pub fn profile_id(&self) -> &str {
        &self.profile.id
    }

    pub async fn protect_saved_key(&mut self, saved_key: Option<&str>) {
        if let Ok(Some(Authorization::Inference(credential))) = self.resolve().await {
            if saved_key == Some(&credential.key) {
                self.saved = true;
            }
        }
    }

    pub fn mark_saved(&mut self) {
        self.saved = true;
    }

    /// Gives the sign-in up, and tells the key that Phala made for it. RedPill makes one only
    /// for `credential`. Fails when Phala can have made one that does not come.
    pub async fn unused_key(self) -> Result<Option<(ServiceProvider, String)>, Error> {
        let provider = self.profile.provider;
        Ok(self
            .unused_chat_key()
            .await?
            .map(|(key, _)| (provider, key)))
    }

    /// Wait for the final device poll before deciding whether to revoke a refresh token.
    pub async fn unused_chat_key(mut self) -> Result<Option<(String, bool)>, Error> {
        let provider = self.profile.provider;
        if self.saved || provider != ServiceProvider::Phala {
            return Ok(None);
        }
        self.making.stop.cancel();
        if let LoginState::Authorizing(task) = &mut self.state {
            let lost = Error::Account(Reason::AnswerLost);
            if matches!(task.await, Ok(Err(error)) if error == lost) {
                return Err(lost);
            }
        }
        Ok(self
            .making
            .key
            .get()
            .map(|key| (key.clone(), self.making.pair.get().is_some())))
    }

    pub async fn cancel(&mut self) -> Result<(), Error> {
        let provider = self.profile.provider;
        if self.saved || provider != ServiceProvider::Redpill {
            return Ok(());
        }
        let action = "abort";
        if let Ok(Some(Authorization::Inference(credential))) = self.resolve().await {
            if transition_credential(&provider, &credential.key, action)
                .await
                .is_err()
            {
                // Pending credentials also expire server-side. Offline cleanup
                // must not trap the user in an editor or prevent a fresh login.
                tracing::info!("Pending authorization cleanup deferred to server expiry");
            }
        }
        Ok(())
    }
}

#[derive(Debug)]
pub enum CredentialTransition {
    Applied,
    Unavailable,
}

/// Tells RedPill that a new key is kept; it drops the others.
pub async fn keep_key(provider: ServiceProvider, key: &str) -> Result<(), Error> {
    match transition_credential(&provider, key, "activate").await? {
        CredentialTransition::Applied => Ok(()),
        CredentialTransition::Unavailable => Err(Error::Refused(Reason::SignInEnded)),
    }
}

/// Ends a key at its provider: one of the chat, or of a cancelled sign-in to a profile. One that
/// is gone already is fine. `KeyNotDeleted` says that it was asked in vain; any other failure,
/// that it could not be asked.
pub async fn end_key(provider: ServiceProvider, key: &str, phala: &str) -> Result<(), Error> {
    let http = client()?;
    let (revoke, account) = match provider {
        // RFC 7009. A server that takes only the keys of the web sign-in answers the same, and
        // does nothing. Its account request looks at the same records, so it knows at once.
        ServiceProvider::Phala => {
            let revoke = endpoint(phala, &["oauth", "revoke"])?;
            let account = endpoint(phala, &["api", "v1", "private_ai", "self"])?;
            (
                http.post(revoke).form(&[("token", key)]),
                Some(http.get(account).bearer_auth(key)),
            )
        }
        // RedPill reports an already ended key with device_unavailable.
        _ => (http.delete(KEY_URL).bearer_auth(key), None),
    };
    timeout(Duration::from_secs(5), end_at(revoke, account))
        .await
        .map_err(|_| Error::Refused(Reason::TimedOut))?
}

/// `account` is refused once the key has ended. Without it the answer itself tells.
async fn end_at(
    revoke: reqwest::RequestBuilder,
    account: Option<reqwest::RequestBuilder>,
) -> Result<(), Error> {
    let status = |status: StatusCode| {
        if status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS {
            Err("The provider could not be asked to end the key.")
        } else {
            Ok(status)
        }
    };
    let (revoked, _, body) = receive(revoke).await?;
    let revoked = status(revoked)?;
    let ended = match account {
        Some(account) => {
            let reply = account
                .send()
                .await
                .map_err(|_| "The provider could not be asked to end the key.")?;
            status(reply.status())? == StatusCode::UNAUTHORIZED
        }
        None => {
            revoked.is_success()
                || (revoked == StatusCode::UNAUTHORIZED
                    && refusal(body)["detail"]["error"] == "device_unavailable")
        }
    };
    ended
        .then_some(())
        .ok_or(Error::Account(Reason::KeyNotDeleted))
}

/// A key that the app keeps itself, in no profile.
pub struct Issued {
    pub pair: Option<short::Pair>,
    pub key: String,
    pub account_id: String,
    /// Whether the provider still takes it.
    pub active: bool,
}

/// Makes the key of an approved sign-in, which leaves `slot` with it: from then on the app has
/// the key, and ends it if it is of no use.
pub async fn finish(
    slot: &mut Option<PendingLogin>,
    id: &str,
    profile: &ConfidentialProfileInput,
    installation: impl FnOnce() -> Result<Uuid, Error>,
    workspace_id: Option<i64>,
    funding: Option<AccountFunding>,
) -> Result<Issued, Error> {
    let pending = slot.as_mut().ok_or(Error::Refused(Reason::SignInEnded))?;
    let details = pending
        .poll(id)
        .await?
        .ok_or(Error::Refused(Reason::SignInUnfinished))?;
    let ProfileAuth::OAuth { account_id, .. } = details.auth else {
        return Err("The sign-in gave no account.".into());
    };
    let made = pending.credential(id, profile, installation, workspace_id, funding, None);
    // Signing out waits for it. RedPill ends a key by itself that nobody activates.
    let key = timeout(Duration::from_secs(10), made)
        .await
        .map_err(|_| Error::Refused(Reason::TimedOut))??
        .key;
    let pair = pending.making.pair.get().cloned();
    *slot = None;
    let active = keep_key(profile.provider, &key).await.is_ok();
    Ok(Issued {
        pair,
        key,
        account_id,
        active,
    })
}

/// Phala's API, and the origin of its approval page.
pub fn phala_at() -> (&'static str, &'static str) {
    #[cfg(feature = "test-support")]
    if let Some(base) = test_support::PHALA.get() {
        return (base, base);
    }
    (PHALA_API, PHALA_PAGE)
}

/// A sign-in that waits for the user, so that an app that ended can go on with it. It is as
/// secret as the key that comes of it.
#[derive(Clone, Serialize, Deserialize)]
pub struct Waiting {
    pub presentation: LoginPresentation,
    pub profile: ConfidentialProfileInput,
    expires: SystemTime,
    codes: Codes,
}

#[derive(Clone, Serialize, Deserialize)]
enum Codes {
    Phala {
        #[serde(default)]
        short: bool,
        device: String,
        interval: u64,
    },
    Redpill {
        device: Box<StandardDeviceAuthorizationResponse>,
        device_url: DeviceAuthorizationUrl,
        token_url: TokenUrl,
    },
}

impl Waiting {
    /// Asks the provider for a code. `app` is the app's name at Phala, whose approval page and
    /// list of keys show it.
    pub async fn ask(profile: ConfidentialProfileInput, app: &str) -> Result<Self, Error> {
        Self::request(profile, app, "redpill:api-key").await
    }

    async fn request(
        profile: ConfidentialProfileInput,
        app: &str,
        scope: &str,
    ) -> Result<Self, Error> {
        let client = client()?;
        let requested = SystemTime::now();
        let (url, user_code, expires, codes) = match profile.provider {
            ServiceProvider::Phala => {
                let (api, page) = phala_at();
                let (status, data) = request_json(
                    client
                        .post(endpoint(api, &["api", "v1", "auth", "device", "code"])?)
                        .json(&json!({"client_id":app, "scope":scope})),
                )
                .await?;
                if !status.is_success() {
                    return Err(phala_error(status, &data));
                }
                let device = string(&data, "device_code")?;
                let code = string(&data, "user_code")?;
                let url = data
                    .get("verification_uri_complete")
                    .and_then(Value::as_str)
                    .or_else(|| data.get("verification_uri").and_then(Value::as_str))
                    .ok_or("Missing verification URL")?;
                let url = trusted_url(url, page)?;
                let expires = Duration::from_secs(seconds(&data, "expires_in", 900)?);
                let interval = seconds(&data, "interval", 30)?;
                (
                    url,
                    code,
                    expires,
                    Codes::Phala {
                        device,
                        interval,
                        short: scope.contains("offline_access"),
                    },
                )
            }
            ServiceProvider::Redpill => {
                let discovery = response(
                    client.get(endpoint(ISSUER, &[".well-known", "openid-configuration"])?),
                )
                .await?;
                validate_discovery(&discovery)?;
                let device_url = DeviceAuthorizationUrl::from_url(trusted_url(
                    &string(&discovery, "device_authorization_endpoint")?,
                    ISSUER,
                )?);
                let token_url = TokenUrl::from_url(trusted_url(
                    &string(&discovery, "token_endpoint")?,
                    ISSUER,
                )?);
                let oauth = redpill_client(device_url.clone(), token_url.clone());
                let device = device_authorization(&client, &oauth).await?;
                let url = trusted_url(
                    device
                        .verification_uri_complete()
                        .map(|url| url.secret().as_str())
                        .unwrap_or(device.verification_uri().as_str()),
                    VERIFICATION_ORIGIN,
                )?;
                let code = device.user_code().secret().clone();
                let codes = Codes::Redpill {
                    device: Box::new(device),
                    device_url,
                    token_url,
                };
                (url, code, LOGIN_TIMEOUT, codes)
            }
            ServiceProvider::Custom => {
                return Err("Account sign-in is only available for Phala and RedPill.".into())
            }
        };
        Ok(Self {
            presentation: LoginPresentation {
                id: Uuid::new_v4().to_string(),
                url: url.to_string(),
                user_code: Some(user_code),
            },
            profile,
            expires: requested + expires,
            codes,
        })
    }

    /// Waits for the user's approval. `again` when an app that ended did so before: its last
    /// answer may have been the key.
    pub fn follow(self, app: &'static str, again: bool) -> Result<PendingLogin, Error> {
        let left = self.expires.duration_since(SystemTime::now());
        let left = left.map_err(|_| Error::Account(Reason::Expired))?;
        let client = client()?;
        let making = Making {
            short: matches!(&self.codes, Codes::Phala { short: true, .. }),
            again,
            ..Making::default()
        };
        let worker = match self.codes {
            Codes::Phala {
                device, interval, ..
            } => {
                let (making, expires) = (making.clone(), self.expires);
                tokio::spawn(async move {
                    let (api, _) = phala_at();
                    phala(client, app, device, interval, expires, &making, api)
                        .await
                        .map(Authorization::Inference)
                })
            }
            Codes::Redpill {
                device,
                device_url,
                token_url,
            } => {
                let oauth = redpill_client(device_url, token_url);
                let userinfo = endpoint(ISSUER, &["oauth", "userinfo"])?;
                tokio::spawn(async move {
                    timeout(left, async move {
                        redpill(&client, &oauth, &device, userinfo.as_str(), ACCOUNT_URL).await
                    })
                    .await
                    .map_err(|_| Error::Account(Reason::Expired))?
                })
            }
        };
        Ok(PendingLogin {
            making,
            ..PendingLogin::new(self.presentation, self.profile, worker)
        })
    }
}

/// Begins a sign-in that ends with the app, see [`Waiting::ask`].
pub async fn begin(
    profile: ConfidentialProfileInput,
    app: &'static str,
) -> Result<PendingLogin, Error> {
    Waiting::ask(profile, app).await?.follow(app, false)
}

/// The desktop Chat host alone asks for a refresh token. Proxy profiles use begin.
pub async fn begin_chat(
    profile: ConfidentialProfileInput,
    can_store: bool,
) -> Result<PendingLogin, Error> {
    if profile.provider != ServiceProvider::Phala || !short::enabled("phala") {
        return Err("Chat tokens are unavailable.".into());
    }
    if !can_store {
        return begin(profile, short::APP).await;
    }
    Waiting::request(profile, short::APP, "redpill:api-key offline_access")
        .await?
        .follow(short::APP, false)
}

/// A sign-in at a stand-in for Phala.
#[cfg(any(test, feature = "test-support"))]
pub mod test_support {
    use super::*;

    /// Where the stand-in for Phala is, for all that this process asks of Phala.
    pub static PHALA: OnceLock<String> = OnceLock::new();
    pub static REDPILL_KEY: OnceLock<String> = OnceLock::new();

    pub fn valid() -> SystemTime {
        SystemTime::now() + Duration::from_secs(900)
    }

    /// Ends the whole sign-in, as 15 minutes would.
    pub fn expire(pending: &mut PendingLogin) {
        pending.deadline = Instant::now();
    }

    /// A sign-in at the Phala that is at `base`.
    pub fn phala_login(base: String, expires: SystemTime) -> PendingLogin {
        let profile = ConfidentialProfileInput {
            id: "chat".into(),
            name: "Chat".into(),
            provider: ServiceProvider::Phala,
            remote_url: String::new(),
        };
        phala_login_for(profile, base, expires)
    }

    /// As [`phala_login`], for this profile.
    pub fn phala_login_for(
        profile: ConfidentialProfileInput,
        base: String,
        expires: SystemTime,
    ) -> PendingLogin {
        let api = base.clone();
        let making = Making::default();
        let seen = making.clone();
        let worker = tokio::spawn(async move {
            phala(
                client().unwrap(),
                "test-app",
                "test-device".into(),
                0,
                expires,
                &seen,
                &base,
            )
            .await
            .map(Authorization::Inference)
        });
        let presentation = LoginPresentation {
            id: "login".into(),
            url: String::new(),
            user_code: None,
        };
        PendingLogin {
            making,
            phala: api,
            ..PendingLogin::new(presentation, profile, worker)
        }
    }
}

#[cfg(test)]
mod tests;
