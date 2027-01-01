//! What is left on an API key, as the gateway says.

use std::{sync::Arc, time::Duration};

use agent_bridge::proxy::VerifiedService;
use axum::{
    body::{to_bytes, Body},
    http::{header, HeaderValue, Request, StatusCode},
};
use desktop_core::contracts::{AccountBalance, AccountScope};
use serde_json::Value;
use tokio::time::timeout;

use crate::Error;

pub(crate) async fn key_usage(
    service: Arc<dyn VerifiedService>,
    key: &str,
) -> Result<Option<AccountBalance>, Error> {
    let unavailable = |reason: &'static str| {
        tracing::debug!(reason, "Key usage unavailable");
        Error::from(reason)
    };
    timeout(Duration::from_secs(35), async {
        let mut bearer = HeaderValue::from_str(&format!("Bearer {key}"))
            .map_err(|_| unavailable("cannot build request"))?;
        bearer.set_sensitive(true);
        let request = Request::get("/v1/usage")
            .header(header::AUTHORIZATION, bearer)
            .body(Body::empty())
            .map_err(|_| unavailable("cannot build request"))?;
        let response = service.call(request, None).await;
        let status = response.status();
        if !status.is_success() {
            tracing::debug!(status = status.as_u16(), "Key usage unavailable");
            return match status {
                StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN | StatusCode::NOT_FOUND => {
                    Ok(None)
                }
                _ => Err("Key usage request failed".into()),
            };
        }
        let bytes = to_bytes(response.into_body(), 65_536)
            .await
            .map_err(|_| unavailable("cannot read response body"))?;
        let balance = serde_json::from_slice(&bytes)
            .map_err(|_| "invalid JSON")
            .and_then(|data| parse_key_usage(&data).ok_or("no usable data"))
            .inspect_err(|&reason| tracing::debug!(reason, "Key usage unavailable"))
            .ok();
        Ok(balance)
    })
    .await
    .map_err(|_| unavailable("request timed out"))?
}

fn parse_key_usage(data: &Value) -> Option<AccountBalance> {
    let subscription_inactive = data["isValid"].as_bool() == Some(false)
        && data["status"].as_str() == Some("subscription_inactive");
    let quota = &data["quota"];
    let (balance_usd, used_percent, resets_at, plan_name) = if subscription_inactive {
        (None, None, None, None)
    } else if quota["unit"].as_str() == Some("%") {
        let used = quota["used"].as_u64().filter(|percent| *percent <= 100)?;
        let reset = data["rate_limits"][0]["reset_at"]
            .as_str()
            .and_then(desktop_core::account::subscription_reset_at)
            .map(str::to_owned);
        let plan_name = data["planName"]
            .as_str()
            .filter(|name| !name.is_empty() && name.len() <= 16384)
            .map(str::to_owned);
        (None, Some(used as u8), reset, plan_name)
    } else if data["unit"].as_str() == Some("USD") {
        let remaining = data["remaining"].as_number()?;
        (Some(remaining.to_string()), None, None, None)
    } else {
        return None;
    };
    Some(AccountBalance {
        balance_usd,
        can_top_up: false,
        organization_id: None,
        granted_usd: None,
        scope: AccountScope::default(),
        used_percent,
        resets_at,
        plan_name,
        subscription_inactive: Some(subscription_inactive),
        funding: None,
        overflow_to_credits: None,
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn key_subscription_usage_reads_plan_percent_and_weekly_reset() {
        let reset = "2026-12-07T08:00:00.000Z";
        let balance = parse_key_usage(&json!({
            "mode": "quota_limited", "isValid": true, "status": "active", "planName": "Pro",
            "quota": {"limit": 100, "used": 20, "remaining": 80, "unit": "%"},
            "rate_limits": [{"window": "7d", "limit": 100, "used": 20, "remaining": 80, "reset_at": reset}]
        }))
        .unwrap();
        assert_eq!(balance.used_percent, Some(20));
        assert_eq!(balance.resets_at.as_deref(), Some(reset));
        assert_eq!(balance.plan_name.as_deref(), Some("Pro"));
        assert_eq!(balance.balance_usd, None);
        assert_eq!(balance.scope, AccountScope::default());
        assert_eq!(balance.subscription_inactive, Some(false));
    }

    #[test]
    fn key_balance_uses_top_level_usd_and_never_allows_top_up() {
        let balance = parse_key_usage(&json!({
            "mode": "quota_limited", "isValid": true, "status": "active", "planName": "Balance",
            "unit": "USD", "remaining": 12.25,
            "quota": {"limit": 30, "used": 4.1, "remaining": 25.9, "unit": "USD"}
        }))
        .unwrap();
        assert_eq!(balance.balance_usd.as_deref(), Some("12.25"));
        assert_eq!(balance.plan_name, None);
        assert_eq!(balance.used_percent, None);
        assert_eq!(balance.scope, AccountScope::default());
        assert!(!balance.can_top_up);

        assert!(parse_key_usage(&json!({
            "mode": "unrestricted", "isValid": true, "status": "active", "planName": "Balance",
            "unit": "USD"
        }))
        .is_none());
    }

    #[test]
    fn lapsed_key_subscription_has_no_usage_or_balance() {
        let balance = parse_key_usage(&json!({
            "isValid": false, "status": "subscription_inactive",
            "expires_at": "2026-11-30T08:00:00.000Z"
        }))
        .unwrap();
        assert_eq!(balance.subscription_inactive, Some(true));
        assert_eq!(balance.used_percent, None);
        assert_eq!(balance.balance_usd, None);
    }

    #[tokio::test(start_paused = true)]
    async fn key_usage_distinguishes_absent_usage_from_failed_refreshes() {
        use agent_bridge::proxy::{
            ForwardContext, VerifiedResponse, VerifiedService, VerifierRefusal,
        };
        use axum::{body::Body, http::Request, response::IntoResponse, Extension};

        enum UsageBody {
            Text(&'static str),
            VerifierUnavailable,
            Oversized,
            Interrupted,
            Pending,
        }

        struct UsageService(StatusCode, UsageBody);
        impl VerifiedService for UsageService {
            fn call(
                self: Arc<Self>,
                request: Request<Body>,
                context: Option<ForwardContext>,
            ) -> VerifiedResponse {
                assert!(context.is_none());
                assert_eq!(request.method(), "GET");
                assert_eq!(request.uri(), "/v1/usage");
                assert_eq!(request.headers()["authorization"], "Bearer test-key");
                assert!(request.headers()["authorization"].is_sensitive());
                Box::pin(async move {
                    let body = match self.1 {
                        UsageBody::Text(text) => Body::from(text),
                        UsageBody::VerifierUnavailable => {
                            return (
                                self.0,
                                Extension(VerifierRefusal::NotSent),
                                "Verification changed before the request was sent",
                            )
                                .into_response();
                        }
                        UsageBody::Oversized => Body::from(format!(
                            r#"{{"unit":"USD","remaining":5,"padding":"{}"}}"#,
                            "x".repeat(65_536)
                        )),
                        UsageBody::Interrupted => Body::from_stream(futures_util::stream::iter([
                            Ok(r#"{"unit":"USD","remaining":5}"#),
                            Err(std::io::Error::other("interrupted")),
                        ])),
                        UsageBody::Pending => Body::from_stream(futures_util::stream::pending::<
                            Result<&'static str, std::io::Error>,
                        >()),
                    };
                    (self.0, body).into_response()
                })
            }
        }

        use UsageBody::*;
        for (case, status, body) in [
            ("denied key", StatusCode::UNAUTHORIZED, Text("Unavailable")),
            ("forbidden key", StatusCode::FORBIDDEN, Text("Unavailable")),
            ("missing route", StatusCode::NOT_FOUND, Text("Unavailable")),
            ("non-JSON body", StatusCode::OK, Text("Unavailable")),
            ("unknown shape", StatusCode::OK, Text(r#"{"usage":[]}"#)),
            (
                "missing percent used",
                StatusCode::OK,
                Text(r#"{"quota":{"unit":"%"}}"#),
            ),
            (
                "percent used above 100",
                StatusCode::OK,
                Text(r#"{"quota":{"unit":"%","used":101}}"#),
            ),
            (
                "non-numeric USD remaining",
                StatusCode::OK,
                Text(r#"{"unit":"USD","remaining":"5"}"#),
            ),
        ] {
            let result = key_usage(Arc::new(UsageService(status, body)), "test-key").await;
            assert!(matches!(result, Ok(None)), "{case}: {result:?}");
        }

        for (case, status, body) in [
            (
                "redirect",
                StatusCode::FOUND,
                Text(r#"{"unit":"USD","remaining":5}"#),
            ),
            (
                "control plane unavailable",
                StatusCode::SERVICE_UNAVAILABLE,
                Text("Unavailable"),
            ),
            ("bad gateway", StatusCode::BAD_GATEWAY, Text("Unavailable")),
            (
                "verifier unavailable",
                StatusCode::SERVICE_UNAVAILABLE,
                VerifierUnavailable,
            ),
            ("timeout", StatusCode::OK, Pending),
            ("oversized body", StatusCode::OK, Oversized),
            ("interrupted body", StatusCode::OK, Interrupted),
        ] {
            let result = key_usage(Arc::new(UsageService(status, body)), "test-key").await;
            assert!(result.is_err(), "{case}: {result:?}");
        }
    }
}
