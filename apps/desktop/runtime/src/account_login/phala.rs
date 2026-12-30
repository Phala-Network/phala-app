use std::time::SystemTime;

use super::*;

/// The longest pause after a lost answer. Phala's approval page takes the app
/// for disconnected after 35 seconds without a request.
const MAX_PAUSE: u64 = 30;

/// Waits for the user's approval until the device code expires, in `expires` seconds.
pub(super) async fn phala(
    client: Client,
    device: String,
    interval: u64,
    expires: u64,
    base: &str,
) -> Result<Credential, Error> {
    timeout(
        Duration::from_secs(expires),
        phala_at(client, device, interval, expires, base),
    )
    .await
    .map_err(|_| Error::account("Account: Authorization expired; sign in again."))?
}

/// Repeats a request until it is answered, with growing pauses (RFC 8628 §3.5).
/// Also returns whether an earlier answer was lost.
async fn answered(
    request: reqwest::RequestBuilder,
    interval: u64,
) -> Result<(StatusCode, Value, bool), Error> {
    let mut pause = interval;
    let mut lost = false;
    loop {
        let attempt = request.try_clone().ok_or("Cannot repeat account request")?;
        match request_json(attempt).await {
            Ok((status, data)) => return Ok((status, data, lost)),
            Err(RequestError::Rejected(error)) => return Err(error),
            Err(RequestError::Unanswered(_)) => {
                lost = true;
                pause = (pause * 2).min(MAX_PAUSE).max(interval);
                tokio::time::sleep(Duration::from_secs(pause)).await;
            }
        }
    }
}

/// Polls Phala's device authorization (RFC 8628). Its endpoints take JSON and
/// nest errors under `detail`, as Phala's own CLI expects, rather than the
/// form bodies and top-level errors of RFC 8628 §3.4-3.5 that the `oauth2`
/// crate speaks, so the polling is written out here. Phala's CLI polls the
/// same way (`extractRfc8628Error`,
/// https://github.com/Phala-Network/phala-cloud/blob/main/cli/src/commands/login/error-handling.ts).
pub(super) async fn phala_at(
    client: Client,
    device: String,
    mut interval: u64,
    expires: u64,
    base: &str,
) -> Result<Credential, Error> {
    // Unlike the timer, the wall clock counts the time the computer sleeps.
    let started = SystemTime::now();
    loop {
        tokio::time::sleep(Duration::from_secs(interval)).await;
        let (status, data, lost) = answered(client.post(desktop_core::endpoint(base, &["api", "v1", "auth", "device", "token"])?)
            .json(&json!({"device_code":device,"client_id":"private-ai-proxy","grant_type":"urn:ietf:params:oauth:grant-type:device_code"})), interval).await?;
        if !status.is_success() {
            match protocol_error(&data) {
                Some("authorization_pending") => continue,
                // RFC 8628 §3.5: 5 more seconds for this and every later request.
                Some("slow_down") => {
                    interval += 5;
                    continue;
                }
                // Phala answers the same for a used code as for an expired one.
                Some("expired_token")
                    if lost
                        && started
                            .elapsed()
                            .is_ok_and(|elapsed| elapsed.as_secs() < expires) =>
                {
                    return Err(Error::account(
                        "Account: Sign-in was approved, but the answer was lost. Sign in again, and delete the newest unused key \"private-ai-proxy\" in the Phala console.",
                    ));
                }
                _ => return Err(account_error(status, &data)),
            }
        }
        let key = desktop_core::config::validate_api_key(&string(&data, "access_token")?)?;
        let (status, metadata, _) = answered(
            client
                .get(desktop_core::endpoint(
                    base,
                    &["api", "v1", "private_ai", "self"],
                )?)
                .timeout(Duration::from_secs(5))
                .bearer_auth(&key),
            interval,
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
        let account = string(
            metadata
                .get("user")
                .ok_or(Error::account("Account: Missing account identity"))?,
            "username",
        )?;
        let auth = ProfileAuth::OAuth {
            account_id: account.clone(),
            account_name: Some(account),
            images: None,
            funding: None,
            overflow_to_credits: None,
            scope: Some(Box::new(AccountScope {
                workspace: Some(workspace),
                workspace_slug: Some(string(
                    metadata.get("workspace").ok_or("Missing workspace")?,
                    "slug",
                )?),
                ..AccountScope::default()
            })),
        };
        return Ok(Credential { key, auth });
    }
}
