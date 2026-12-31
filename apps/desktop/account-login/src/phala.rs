use reqwest::header::RETRY_AFTER;

use super::*;

/// The longest pause after a lost answer. Phala's approval page takes the app
/// for disconnected after 35 seconds without a request.
const MAX_PAUSE: u64 = 30;
/// How long a sign-in that was given up waits for its last answer.
const LAST_ANSWER: Duration = Duration::from_secs(5);

/// Waits for the user's approval, then for the account, until the device code expires.
pub(super) async fn phala(
    client: Client,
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
        approved_key(&client, device, interval, expires, making, base),
    )
    .await
    .map_err(|_| Error::account(Text::AccountExpired))??;
    // `making` has the key by now, and whoever gives the sign-in up ends it.
    timeout(left(), key_account(&client, key, interval, making, base))
        .await
        .map_err(|_| Error::account(Text::AccountUnread))?
}

/// Repeats a request while the service is out of reach or temporarily
/// unavailable, with growing pauses (RFC 8628 §3.5) and at least `Retry-After`.
/// `lost` tells afterwards whether an answer was lost.
async fn answered(
    request: &reqwest::RequestBuilder,
    interval: u64,
    making: &Making,
    lost: &mut bool,
) -> Result<(StatusCode, Value), Error> {
    let mut pause = interval;
    loop {
        let wait = match receive(again(request)?).await {
            Ok((
                StatusCode::BAD_GATEWAY
                | StatusCode::SERVICE_UNAVAILABLE
                | StatusCode::GATEWAY_TIMEOUT,
                headers,
                _,
            )) => retry_after(&headers),
            Ok((status, headers, bytes)) => {
                let data = decode(status, &bytes)?;
                if protocol_error(&data) != Some("temporarily_unavailable") {
                    return Ok((status, data));
                }
                retry_after(&headers)
            }
            Err(RequestError::Rejected(error)) => return Err(error),
            Err(RequestError::Unanswered(_)) => None,
        };
        *lost = true;
        pause = (pause * 2).min(MAX_PAUSE).max(interval);
        making
            .pause(Duration::from_secs(pause).max(wait.unwrap_or_default()))
            .await?;
    }
}

fn again(request: &reqwest::RequestBuilder) -> Result<reqwest::RequestBuilder, Error> {
    Ok(request.try_clone().ok_or("Cannot repeat account request")?)
}

/// `Retry-After` in seconds or as a date (RFC 9110 §10.2.3).
fn retry_after(headers: &HeaderMap) -> Option<Duration> {
    let value = headers.get(RETRY_AFTER)?.to_str().ok()?;
    if let Ok(seconds) = value.parse() {
        return Some(Duration::from_secs(seconds));
    }
    let date = httpdate::parse_http_date(value).ok()?;
    date.duration_since(SystemTime::now()).ok()
}

/// Polls Phala's device authorization (RFC 8628). Its endpoints take JSON and
/// nest errors under `detail`, as Phala's own CLI expects, rather than the
/// form bodies and top-level errors of RFC 8628 §3.4-3.5 that the `oauth2`
/// crate speaks, so the polling is written out here. Phala's CLI polls the
/// same way (`extractRfc8628Error`,
/// https://github.com/Phala-Network/phala-cloud/blob/main/cli/src/commands/login/error-handling.ts).
pub(super) async fn approved_key(
    client: &Client,
    device: String,
    mut interval: u64,
    expires: SystemTime,
    making: &Making,
    base: &str,
) -> Result<String, Error> {
    let request = client
        .post(desktop_core::endpoint(base, &["api", "v1", "auth", "device", "token"])?)
        .json(&json!({"device_code":device,"client_id":"private-ai-proxy","grant_type":"urn:ietf:params:oauth:grant-type:device_code"}));
    // Kept for good: a poll can be pending while an earlier one still makes the key.
    let mut lost = false;
    loop {
        let answer = async {
            making.pause(Duration::from_secs(interval)).await?;
            answered(&request, interval, making, &mut lost).await
        };
        let mut last = false;
        let (status, data) = match answer.await {
            // Given up, but the lost answer may have been the key: asks once more.
            Err(_) if lost && making.stop.is_cancelled() => {
                last = true;
                timeout(LAST_ANSWER, request_json(again(&request)?))
                    .await
                    .map_err(|_| Error::account(Text::AccountTimedOut))??
            }
            answer => answer?,
        };
        if !status.is_success() {
            match protocol_error(&data) {
                Some("authorization_pending") if !last => continue,
                // RFC 8628 §3.5: 5 more seconds for this and every later request.
                Some("slow_down") if !last => {
                    interval += 5;
                    continue;
                }
                // Phala answers the same for a used code as for an expired one. Unlike
                // the timer, the wall clock counts the time the computer sleeps.
                Some("expired_token") if lost && SystemTime::now() < expires => {
                    return Err(Error::account(Text::AccountAnswerLost));
                }
                _ => return Err(account_error(status, &data)),
            }
        }
        let key = desktop_core::config::validate_api_key(&string(&data, "access_token")?)?;
        making.key.get_or_init(|| key.clone());
        return Ok(key);
    }
}

/// The account that `key` belongs to.
async fn key_account(
    client: &Client,
    key: String,
    interval: u64,
    making: &Making,
    base: &str,
) -> Result<Credential, Error> {
    let (status, metadata) = answered(
        &client
            .get(desktop_core::endpoint(
                base,
                &["api", "v1", "private_ai", "self"],
            )?)
            .timeout(Duration::from_secs(5))
            .bearer_auth(&key),
        interval,
        making,
        &mut false,
    )
    .await?;
    if !status.is_success() {
        return Err(account_error(status, &metadata));
    }
    let workspace = string(
        metadata
            .get("workspace")
            .ok_or(Error::account("Account: Missing workspace identity"))?,
        "name",
    )?;
    let user = metadata
        .get("user")
        .ok_or(Error::account("Account: Missing account identity"))?;
    let account = string(user, "username")?;
    let auth = ProfileAuth::OAuth {
        // The name can change. A server that is not up to date gives only that.
        account_id: string(user, "id").unwrap_or_else(|_| account.clone()),
        account_name: Some(account),
        images: None,
        funding: serde_json::from_value(metadata["funding"].clone()).ok(),
        overflow_to_credits: metadata["overflow_to_credits"].as_bool(),
        scope: Some(Box::new(AccountScope {
            workspace: Some(workspace),
            workspace_slug: Some(string(
                metadata.get("workspace").ok_or("Missing workspace")?,
                "slug",
            )?),
            ..AccountScope::default()
        })),
    };
    Ok(Credential { key, auth })
}
