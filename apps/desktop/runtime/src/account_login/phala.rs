use super::*;

pub(super) async fn phala(
    client: Client,
    device: String,
    interval: u64,
    making: &Making,
) -> Result<Credential, Error> {
    phala_at(client, device, interval, making, PHALA_API).await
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
    making: &Making,
    base: &str,
) -> Result<Credential, Error> {
    loop {
        tokio::select! {
            () = making.stop.cancelled() => return Err("The sign-in was cancelled.".into()),
            () = tokio::time::sleep(Duration::from_secs(interval)) => {}
        }
        let (status, data) = request_json(client.post(desktop_core::endpoint(base, &["api", "v1", "auth", "device", "token"])?)
            .json(&json!({"device_code":device,"client_id":"private-ai-proxy","grant_type":"urn:ietf:params:oauth:grant-type:device_code"}))).await?;
        if !status.is_success() {
            match protocol_error(&data) {
                Some("authorization_pending") => continue,
                // RFC 8628 §3.5: 5 more seconds for this and every later request.
                Some("slow_down") => {
                    interval += 5;
                    continue;
                }
                _ => return Err(account_error(status, &data)),
            }
        }
        let key = desktop_core::config::validate_api_key(&string(&data, "access_token")?)?;
        making.key.get_or_init(|| key.clone());
        let metadata = response(
            client
                .get(desktop_core::endpoint(
                    base,
                    &["api", "v1", "private_ai", "self"],
                )?)
                .timeout(Duration::from_secs(5))
                .bearer_auth(&key),
        )
        .await;
        let auth = metadata.and_then(|metadata| {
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
            Ok(ProfileAuth::OAuth {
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
            })
        });
        return Ok(Credential { key, auth: auth? });
    }
}
