use super::*;

pub async fn account_details(key: &str) -> Result<AccountLoginDetails, Error> {
    let account = response(client()?.get(ACCOUNT_URL).bearer_auth(key)).await?;
    redpill_details(&account).map_err(|_| Error::Account(Reason::DetailsUnavailable))
}

pub(super) fn amount(value: &Value, field: &str) -> Result<String, Error> {
    let text = string(value, field)?;
    if !text.parse::<f64>().is_ok_and(f64::is_finite) {
        return Err("Invalid balance response".into());
    }
    Ok(text)
}

pub async fn account_balance(
    provider: &ServiceProvider,
    secret: &str,
) -> Result<Option<AccountBalance>, Error> {
    let (status, data) = balance_request(provider, secret).await?;
    if *provider == ServiceProvider::Phala && status.is_success() && data.get("credits").is_none() {
        return Err("Missing balance response".into());
    }
    parse_account_balance(provider, status, &data)
}

pub(super) async fn balance_request(
    provider: &ServiceProvider,
    secret: &str,
) -> Result<(StatusCode, Value), Error> {
    let url = match provider {
        ServiceProvider::Phala => endpoint(phala_at().0, &["api", "v1", "private_ai", "self"])?,
        ServiceProvider::Redpill => endpoint("https://service.redpill.ai/api/oauth/balance", &[])?,
        ServiceProvider::Custom => {
            return Err("Balance is only available for Phala and RedPill accounts".into())
        }
    };
    request_json(client()?.get(url).bearer_auth(secret)).await
}

pub(super) fn parse_account_balance(
    provider: &ServiceProvider,
    status: StatusCode,
    data: &Value,
) -> Result<Option<AccountBalance>, Error> {
    if status == StatusCode::UNAUTHORIZED {
        return Ok(None);
    }
    if status == StatusCode::FORBIDDEN
        && (*provider == ServiceProvider::Phala
            || protocol_error(data) == Some("billing_permission_required"))
    {
        return Ok(None);
    }
    if !status.is_success() {
        return Err(match provider {
            ServiceProvider::Phala => phala_error(status, data),
            _ => account_error(status, data),
        });
    }
    Ok(Some(match provider {
        ServiceProvider::Phala => {
            // Cloud omits workspace credits for a Chat access token.
            let credits = data.get("credits");
            let workspace = data.get("workspace").ok_or("Missing workspace")?;
            let key = phala_key_billing(data);
            AccountBalance {
                balance_usd: credits.map(|value| amount(value, "balance")).transpose()?,
                can_top_up: true,
                organization_id: None,
                granted_usd: credits
                    .map(|value| amount(value, "granted_balance"))
                    .transpose()?,
                used_percent: key.used_percent,
                resets_at: key.resets_at,
                plan_name: key.plan_name,
                subscription_inactive: key.subscription_inactive,
                funding: key.funding,
                overflow_to_credits: key.overflow_to_credits,
                scope: AccountScope {
                    workspace_slug: string(workspace, "slug").ok(),
                    workspace: Some(string(workspace, "name")?),
                    ..AccountScope::default()
                },
            }
        }
        _ => AccountBalance {
            balance_usd: Some(amount(data, "balance_usd")?),
            can_top_up: data
                .get("can_top_up")
                .and_then(Value::as_bool)
                .ok_or("Invalid billing permissions response")?,
            organization_id: Some(string(data, "organization_id")?),
            granted_usd: None,
            used_percent: used_percent(data),
            resets_at: resets_at(data),
            plan_name: string(data, "plan_name").ok(),
            subscription_inactive: Some(data["subscription_inactive"] == true),
            funding: serde_json::from_value(data["funding"].clone()).ok(),
            overflow_to_credits: data["overflow_to_credits"].as_bool(),
            scope: AccountScope {
                organization_id: Some(string(data, "organization_id")?),
                organization_slug: Some(string(data, "organization_slug")?),
                organization: Some(string(data, "organization_name")?),
                workspace: data
                    .get("workspace_name")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                workspace_slug: None,
                workspace_id: data.get("workspace_id").and_then(Value::as_i64),
            },
        },
    }))
}

fn used_percent(data: &Value) -> Option<u8> {
    let percent = data.get("used_percent").and_then(Value::as_u64)?;
    (percent <= 100).then_some(percent as u8)
}

fn resets_at(data: &Value) -> Option<String> {
    let reset = data.get("resets_at").and_then(Value::as_str)?;
    subscription_reset_at(reset).map(str::to_owned)
}

/// The optional key billing fields of Phala's `GET /api/v1/private_ai/self`.
/// Older Phala servers omit them all; a missing or malformed field stays
/// unknown, so nothing is inferred from it.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct PhalaKeyBilling {
    pub funding: Option<AccountFunding>,
    pub overflow_to_credits: Option<bool>,
    pub used_percent: Option<u8>,
    pub resets_at: Option<String>,
    pub plan_name: Option<String>,
    pub subscription_inactive: Option<bool>,
}

pub(super) fn phala_key_billing(data: &Value) -> PhalaKeyBilling {
    let funding = match data.get("funding").and_then(Value::as_str) {
        Some("credits") => Some(AccountFunding::Credits),
        Some("subscription") => Some(AccountFunding::Subscription),
        _ => None,
    };
    // Plan details describe a subscription key only.
    if funding != Some(AccountFunding::Subscription) {
        return PhalaKeyBilling {
            funding,
            ..PhalaKeyBilling::default()
        };
    }
    let subscription_inactive = data.get("subscription_inactive").and_then(Value::as_bool);
    let active = subscription_inactive != Some(true);
    PhalaKeyBilling {
        funding,
        overflow_to_credits: data.get("overflow_to_credits").and_then(Value::as_bool),
        used_percent: active.then(|| used_percent(data)).flatten(),
        resets_at: active.then(|| resets_at(data)).flatten(),
        plan_name: string(data, "plan_name").ok(),
        subscription_inactive,
    }
}
