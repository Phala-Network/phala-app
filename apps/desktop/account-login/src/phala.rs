use reqwest::header::RETRY_AFTER;

use super::{billing::phala_key_billing, *};

/// The longest pause after a lost answer. Phala's approval page takes the app
/// for disconnected after 35 seconds without a request.
const MAX_PAUSE: u64 = 30;
/// How long a sign-in that was given up waits for its last answer.
const LAST_ANSWER: Duration = Duration::from_secs(5);
/// The longest that [`PendingLogin::unused_key`] takes: for an answer on its way, then the last.
pub const GIVING_UP: Duration = TOKEN_TIMEOUT.saturating_add(LAST_ANSWER);

/// Cloud holds a poll for up to 25 seconds, then may connect the workspace (10),
/// check its plan (30) and create the key (10), which it returns only once.
const TOKEN_TIMEOUT: Duration = Duration::from_secs(120);
/// Cloud asks RedPill about the key (up to 10 seconds) and its plan (up to 30)
/// before it answers `/private_ai/self`.
const KEY_SELF_TIMEOUT: Duration = Duration::from_secs(45);

/// Waits for the user's approval, then for the account, until the device code expires.
pub(super) async fn phala(
    client: Client,
    app: &str,
    device: String,
    interval: u64,
    expires: SystemTime,
    making: &Making,
    base: &str,
) -> Result<Credential, Error> {
    let left = || {
        expires
            .duration_since(SystemTime::now())
            .unwrap_or_default()
    };
    let key = timeout(
        left(),
        approved_key(&client, app, device, interval, expires, making, base),
    )
    .await
    .map_err(|_| Error::Account(Reason::Expired))??;
    // `making` has the key by now, and whoever gives the sign-in up ends it.
    let metadata = tokio::select! {
        biased;
        // Who gives it up waits for the key alone.
        () = making.stop.cancelled() => return Err(CANCELLED.into()),
        read = timeout(left(), key_self(&client, &key, interval, making, base)) => {
            read.map_err(|_| Error::Account(Reason::Unread))??
        }
    };
    let auth = key_account(&metadata)?;
    Ok(Credential { key, auth })
}

/// Repeats the request for the key while Phala is out of reach or its answer is
/// lost, with growing pauses (RFC 8628 §3.5) and at least `Retry-After`. A
/// refusal ends this also when its body cannot be read, and comes with its
/// `Retry-After`. `lost` tells afterwards whether an answer was lost.
async fn answered(
    request: &reqwest::RequestBuilder,
    interval: u64,
    making: &Making,
    lost: &mut bool,
) -> Result<(StatusCode, Value, Duration), Error> {
    let mut pause = interval;
    loop {
        let wait = match receive(again(request)?).await {
            Ok((status, _, Ok(bytes))) if status.is_success() => {
                return Ok((status, decode(status, &bytes)?, Duration::ZERO))
            }
            Ok((status, _, Err(RequestError::Rejected(error)))) if status.is_success() => {
                return Err(error)
            }
            Ok((status, headers, body)) if !status.is_success() => {
                let data = refusal(body);
                let away = matches!(
                    status,
                    StatusCode::BAD_GATEWAY
                        | StatusCode::SERVICE_UNAVAILABLE
                        | StatusCode::GATEWAY_TIMEOUT
                );
                if !away || protocol_error(&data) == Some(UNCONFIRMED) {
                    return Ok((status, data, retry_after(&headers)));
                }
                retry_after(&headers)
            }
            // The connection broke, before the answer or within it.
            _ => Duration::ZERO,
        };
        *lost = true;
        pause = (pause * 2).min(MAX_PAUSE).max(interval);
        making.pause(Duration::from_secs(pause).max(wait)).await?;
    }
}

/// Phala could not confirm the key: the approval stands and the same device code
/// must be retried, which first disables a key the last attempt left behind. So
/// who gives up asks once more, too.
const UNCONFIRMED: &str = "temporarily_unavailable";

fn again(request: &reqwest::RequestBuilder) -> Result<reqwest::RequestBuilder, Error> {
    Ok(request.try_clone().ok_or("Cannot repeat account request")?)
}

/// `Retry-After` in seconds or as a date (RFC 9110 §10.2.3), and nothing without one.
pub(super) fn retry_after(headers: &HeaderMap) -> Duration {
    let value = headers
        .get(RETRY_AFTER)
        .and_then(|value| value.to_str().ok());
    let wait = value.and_then(|value| match value.parse() {
        Ok(seconds) => Some(Duration::from_secs(seconds)),
        Err(_) => {
            let date = httpdate::parse_http_date(value).ok()?;
            date.duration_since(SystemTime::now()).ok()
        }
    });
    wait.unwrap_or_default()
}

/// Polls Phala's device authorization (RFC 8628). Its endpoints take JSON and
/// nest errors under `detail`, as Phala's own CLI expects, rather than the
/// form bodies and top-level errors of RFC 8628 §3.4-3.5 that the `oauth2`
/// crate speaks, so the polling is written out here. Phala's CLI polls the
/// same way (`extractRfc8628Error`,
/// https://github.com/Phala-Network/phala-cloud/blob/main/cli/src/commands/login/error-handling.ts).
pub(super) async fn approved_key(
    client: &Client,
    app: &str,
    device: String,
    mut interval: u64,
    expires: SystemTime,
    making: &Making,
    base: &str,
) -> Result<String, Error> {
    let request = client
        .post(endpoint(base, &["api", "v1", "auth", "device", "token"])?)
        .timeout(TOKEN_TIMEOUT)
        .json(&json!({"device_code":device,"client_id":app,"grant_type":"urn:ietf:params:oauth:grant-type:device_code"}));
    // Kept for good: a poll can be pending while an earlier one still makes the key.
    let mut lost = making.again;
    let mut wait = Duration::ZERO;
    loop {
        let answer = async {
            making
                .pause(Duration::from_secs(interval).max(wait))
                .await?;
            answered(&request, interval, making, &mut lost).await
        };
        let start = SystemTime::now();
        let mut last = false;
        let (status, data, asked) = match answer.await {
            // Given up, but the lost answer may have been the key: asks once more.
            Err(_) if lost && making.stop.is_cancelled() => {
                last = true;
                match timeout(LAST_ANSWER, receive(again(&request)?)).await {
                    Ok(Ok((status, _, Ok(bytes)))) if status.is_success() => {
                        (status, decode(status, &bytes)?, Duration::ZERO)
                    }
                    Ok(Ok((status, _, body)))
                        if status.is_client_error() && status != StatusCode::TOO_MANY_REQUESTS =>
                    {
                        (status, refusal(body), Duration::ZERO)
                    }
                    // Nobody knows now whether there is a key.
                    _ => return Err(Error::Account(Reason::AnswerLost)),
                }
            }
            answer => answer?,
        };
        wait = asked;
        if !status.is_success() {
            match protocol_error(&data) {
                Some("authorization_pending") if !last => continue,
                // RFC 8628 §3.5: 5 more seconds for this and every later request.
                Some(error @ ("slow_down" | UNCONFIRMED)) => {
                    if last {
                        return Err(Error::Account(Reason::AnswerLost));
                    }
                    lost |= error == UNCONFIRMED;
                    interval += 5;
                    continue;
                }
                // Phala answers the same for a used code as for an expired one. Unlike
                // the timer, the wall clock counts the time the computer sleeps.
                Some("expired_token") if lost && SystemTime::now() < expires => {
                    return Err(Error::Account(Reason::AnswerLost));
                }
                _ => return Err(phala_error(status, &data)),
            }
        }
        if making.short
            && data
                .get("refresh_token")
                .is_some_and(|token| !token.is_null())
        {
            let pair = short::Pair::read(&data, start)?;
            making.key.get_or_init(|| pair.refresh.clone());
            let key = pair.access.clone();
            making.pair.get_or_init(|| pair);
            return Ok(key);
        }
        let key = api_key(&data, "access_token")?;
        making.key.get_or_init(|| key.clone());
        return Ok(key);
    }
}

/// Reads what the issued key is for. The approval is spent once Cloud returns
/// the key, so a transient failure repeats only this read, never the sign-in.
pub(super) async fn key_self(
    client: &Client,
    key: &str,
    interval: u64,
    making: &Making,
    base: &str,
) -> Result<Value, Error> {
    let request = client
        .get(endpoint(base, &["api", "v1", "private_ai", "self"])?)
        .timeout(KEY_SELF_TIMEOUT)
        .bearer_auth(key);
    loop {
        let wait = match receive(again(&request)?).await {
            Ok((status, _, Ok(bytes))) if status.is_success() => return decode(status, &bytes),
            // A refusal is final even when its body is cut off or not JSON.
            Ok((status, _, body))
                if !status.is_success()
                    && !status.is_server_error()
                    && status != StatusCode::TOO_MANY_REQUESTS =>
            {
                return Err(phala_error(status, &refusal(body)));
            }
            Ok((_, headers, _)) => retry_after(&headers),
            Err(_) => Duration::ZERO,
        };
        making
            .pause(Duration::from_secs(interval).max(wait))
            .await?;
    }
}

/// The account that the key with this metadata belongs to.
fn key_account(metadata: &Value) -> Result<ProfileAuth, Error> {
    let workspace = metadata
        .get("workspace")
        .ok_or(Error::Account(Reason::WorkspaceUnnamed))?;
    let user = metadata
        .get("user")
        .ok_or(Error::Account(Reason::AccountUnnamed))?;
    let account = string(user, "username")?;
    // Phala's approval page chose the billing method; the key carries it.
    let billing = phala_key_billing(metadata);
    Ok(ProfileAuth::OAuth {
        // The name can change. A server that is not up to date gives only that.
        account_id: string(user, "id").unwrap_or_else(|_| account.clone()),
        account_name: Some(account),
        images: None,
        funding: billing.funding,
        overflow_to_credits: billing.overflow_to_credits,
        scope: Some(Box::new(AccountScope {
            workspace: Some(string(workspace, "name")?),
            // Cloud may have none; only the billing link needs it.
            workspace_slug: string(workspace, "slug").ok(),
            ..AccountScope::default()
        })),
    })
}

/// Phala Cloud's refusals. Its device flow answers RFC 8628 errors under
/// `detail`; other refusals use its structured envelope with an `ERR-NN-NNN`
/// code, which is shown for support but its text is not.
pub(super) fn phala_error(status: StatusCode, data: &Value) -> Error {
    let code = data
        .get("error_code")
        .or_else(|| data.get("detail")?.get("error_code"))
        .and_then(Value::as_str)
        .and_then(support_code);
    Error::Account(match protocol_error(data) {
        Some("expired_token") => Reason::Expired,
        Some("access_denied") => Reason::PhalaDeclined,
        Some("private_ai_plans_unavailable") => Reason::PhalaPlanKeysUnavailable,
        Some("subscription_key_limit_reached") => Reason::PhalaPlanKeyLimit,
        Some("subscription_not_active") => Reason::PhalaPlanUnpaid,
        Some("subscription_state_unavailable") => Reason::PhalaPlanUnknown,
        Some("no_active_subscription") => Reason::PhalaNoPlan,
        Some("private_ai_disabled") => Reason::PhalaPrivateAiOff,
        Some("subscription_owner_required") => Reason::PhalaPlanNotOwner,
        _ if status == StatusCode::UNAUTHORIZED => Reason::PhalaKeyRefused,
        // Cloud's hourly and daily limits count attempts, also those that created no key.
        _ if code == Some((5, 2)) => Reason::PhalaSignInLimit,
        _ => Reason::PhalaRejected {
            status: status.as_u16(),
            code,
        },
    })
}

/// The numbers of an `ERR-NN-NNN`.
fn support_code(code: &str) -> Option<(u8, u16)> {
    let (area, number) = code.strip_prefix("ERR-")?.split_once('-')?;
    let digits =
        |part: &str, length| part.len() == length && part.bytes().all(|byte| byte.is_ascii_digit());
    (digits(area, 2) && digits(number, 3))
        .then(|| Some((area.parse().ok()?, number.parse().ok()?)))?
}
