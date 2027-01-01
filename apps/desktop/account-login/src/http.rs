use super::*;

pub(super) fn client() -> Result<Client, Error> {
    builder()?
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(35))
        .build()
        .map_err(|_| "Cannot initialize account sign-in".into())
}

/// The system's certificates and the process's crypto provider.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn builder() -> Result<reqwest::ClientBuilder, Error> {
    Ok(Client::builder())
}

/// A phone's app has no provider of the process, and Android gives its certificates only
/// through Java. So it is as in the sealed channel: `chat-channel/src/channel.rs`.
#[cfg(any(target_os = "android", target_os = "ios"))]
fn builder() -> Result<reqwest::ClientBuilder, Error> {
    let roots = rustls::RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    };
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let mut tls = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|_| "Cannot initialize account sign-in")?
        .with_root_certificates(roots)
        .with_no_client_auth();
    tls.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Client::builder().use_preconfigured_tls(tls))
}

pub(super) enum RequestError {
    /// A timeout or broken connection: the server may have acted on the request.
    Unanswered(&'static str),
    Rejected(Error),
}

impl From<RequestError> for Error {
    fn from(error: RequestError) -> Self {
        match error {
            RequestError::Unanswered(message) => message.into(),
            RequestError::Rejected(error) => error,
        }
    }
}

/// The status stands even when the body cannot be read.
pub(super) async fn receive(
    request: reqwest::RequestBuilder,
) -> Result<(StatusCode, HeaderMap, Result<Vec<u8>, RequestError>), Error> {
    let response = request
        .send()
        .await
        .map_err(|_| "Account service could not be reached")?;
    let (status, headers) = (response.status(), response.headers().clone());
    Ok((status, headers, body(response).await))
}

/// What a refusal says of itself: nothing when its body is cut off, too large or no JSON.
pub(super) fn refusal(body: Result<Vec<u8>, RequestError>) -> Value {
    body.ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

pub(super) fn decode(status: StatusCode, bytes: &[u8]) -> Result<Value, Error> {
    serde_json::from_slice(bytes).map_err(|_| {
        if status.is_success() {
            "Invalid account response".into()
        } else {
            rejected(status)
        }
    })
}

pub(super) async fn request_json(
    request: reqwest::RequestBuilder,
) -> Result<(StatusCode, Value), Error> {
    let (status, _, bytes) = receive(request).await?;
    match bytes {
        Ok(bytes) => Ok((status, decode(status, &bytes)?)),
        Err(error) if status.is_success() => Err(error.into()),
        Err(_) => Err(rejected(status)),
    }
}

/// Bound untrusted account responses and never include bodies, tokens or URLs in errors.
async fn body(mut response: reqwest::Response) -> Result<Vec<u8>, RequestError> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| RequestError::Unanswered("Account response interrupted"))?
    {
        if bytes.len() + chunk.len() > 65536 {
            return Err(RequestError::Rejected(
                "Account response is too large".into(),
            ));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

/// The account client for the `oauth2` crate, through its documented custom
/// client hook: `oauth2` 5 bundles `reqwest` 0.12, and this client keeps the
/// redirect policy, timeouts and response bound above.
pub(super) async fn oauth_http(
    client: Client,
    request: oauth2::HttpRequest,
) -> Result<oauth2::HttpResponse, std::io::Error> {
    let request = reqwest::Request::try_from(request)
        .map_err(|_| std::io::Error::other("Invalid account request"))?;
    let response = client
        .execute(request)
        .await
        .map_err(|_| std::io::Error::other("Account service could not be reached"))?;
    let mut http = oauth2::http::Response::builder().status(response.status());
    if let Some(headers) = http.headers_mut() {
        *headers = response.headers().clone();
    }
    http.body(
        body(response)
            .await
            .map_err(|error| std::io::Error::other(Error::from(error)))?,
    )
    .map_err(|_| std::io::Error::other("Invalid account response"))
}

pub(super) fn protocol_error(data: &Value) -> Option<&str> {
    data.get("detail")
        .filter(|v| v.is_object())
        .unwrap_or(data)
        .get("error")
        .and_then(Value::as_str)
}

pub(super) fn account_error(status: StatusCode, data: &Value) -> Error {
    Error::Account(match protocol_error(data) {
        Some("org_required") => Reason::OrganizationRequired,
        Some("keys_permission_required" | "organization_permission_required") => {
            Reason::KeysPermissionRequired
        }
        Some("rate_limited") => Reason::BalanceLimited,
        Some("balance_unavailable") => Reason::BalanceUnavailable,
        Some("billing_permission_required") => Reason::BalanceForbidden,
        Some("account_mapping_conflict") => Reason::Conflict,
        Some(
            "account_setup_unavailable"
            | "account_service_unavailable"
            | "organization_unavailable"
            | "authorization_unavailable",
        ) => Reason::SetupUnavailable,
        Some("device_disabled") => Reason::DeviceDisabled,
        Some("subscription_keys_disabled") => Reason::SubscriptionKeysUnavailable,
        Some("subscription_personal_org_only") => Reason::SubscriptionPersonalOnly,
        Some("no_active_subscription") => Reason::NoSubscription,
        Some("subscription_key_limit_reached") => Reason::SubscriptionKeyLimit,
        Some("device_migration_required" | "device_credential_mismatch") => {
            Reason::DeviceCredentialBroken
        }
        Some(
            "invalid_authorization"
            | "invalid_identity"
            | "credentials_required"
            | "device_unavailable",
        ) => Reason::AuthorizationInvalid,
        Some("key_store_unavailable") => Reason::CredentialServiceUnavailable,
        Some("account_unavailable") => Reason::Unavailable,
        Some("not_available") => Reason::SignInUnavailable,
        Some("access_denied") => Reason::Declined,
        Some("expired_token") => Reason::Expired,
        _ => return rejected(status),
    })
}

/// A refusal the account service did not explain.
fn rejected(status: StatusCode) -> Error {
    Error::Account(Reason::Rejected {
        status: status.as_u16(),
    })
}

pub(super) async fn response(request: reqwest::RequestBuilder) -> Result<Value, Error> {
    let (status, data) = request_json(request).await?;
    if !status.is_success() {
        return Err(account_error(status, &data));
    }
    Ok(data)
}

pub(super) fn string(data: &Value, field: &str) -> Result<String, Error> {
    data.get(field)
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty() && v.len() <= 16384)
        .map(str::to_owned)
        .ok_or_else(|| format!("Invalid account response: {field}").into())
}

pub(super) fn api_key(data: &Value, field: &str) -> Result<String, Error> {
    let key = string(data, field)?.trim().to_owned();
    if !is_api_key(&key) {
        return Err(format!("Invalid account response: {field}").into());
    }
    Ok(key)
}

pub(super) fn seconds(data: &Value, field: &str, max: u64) -> Result<u64, Error> {
    data.get(field)
        .and_then(Value::as_u64)
        .filter(|v| *v > 0 && *v <= max)
        .ok_or_else(|| format!("Invalid account response: {field}").into())
}

pub(super) fn trusted_url(value: &str, origin: &str) -> Result<Url, Error> {
    let url = Url::parse(value).map_err(|_| "Invalid authorization URL")?;
    if url.origin().ascii_serialization() != origin
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("Untrusted authorization URL".into());
    }
    Ok(url)
}
