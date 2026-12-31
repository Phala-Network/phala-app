use super::*;
use std::sync::Arc;

use axum::{
    http::HeaderMap,
    routing::{get, post},
    Json, Router,
};
use desktop_core::protocol;
use tokio::net::TcpListener;
use tokio_util::task::AbortOnDropHandle;

#[test]
fn account_presentation_uses_clerk_identity_and_restricts_avatar_sources() {
    let data = json!({
        "user_id": "user_alice", "user_name": "Alice Example",
        "user_image_url": "https://img.clerk.com/alice",
        "organization_id": "org_test", "organization_slug": "research-team", "organization_name": "Research", "organization_image_url": "https://images.clerk.dev/research",
        "workspaces": [{"id": 1, "name": "Default", "is_default": true}]
    });
    let details = redpill_details(&data).unwrap();
    let ProfileAuth::OAuth {
        account_id,
        account_name,
        images,
        scope,
        ..
    } = details.auth
    else {
        panic!("Expected OAuth identity")
    };
    assert_eq!(account_id, "user_alice");
    assert_eq!(account_name.as_deref(), Some("Alice Example"));
    assert_eq!(
        images.unwrap().organization.as_deref(),
        Some("https://images.clerk.dev/research")
    );
    assert_eq!(scope.unwrap().organization.as_deref(), Some("Research"));
    for url in [
        "http://img.clerk.com/a",
        "https://example.com/a",
        "https://img.clerk.com.evil.test/a",
        "https://user:secret@img.clerk.com/a",
    ] {
        assert!(avatar_url(&json!({"image":url}), "image").is_none());
    }
}

#[test]
fn billing_permissions_hide_denied_balances_and_bind_links_to_the_organization() {
    let denied = json!({"detail":{"error":"billing_permission_required"}});
    assert!(parse_account_balance(
        &ServiceProvider::Redpill,
        StatusCode::UNAUTHORIZED,
        &json!({})
    )
    .unwrap()
    .is_none());
    assert!(
        parse_account_balance(&ServiceProvider::Redpill, StatusCode::FORBIDDEN, &denied)
            .unwrap()
            .is_none()
    );
    assert!(parse_account_balance(
        &ServiceProvider::Redpill,
        StatusCode::SERVICE_UNAVAILABLE,
        &json!({})
    )
    .is_err());
    let data = json!({"balance_usd":"0", "organization_id":"org_test", "organization_slug":"research-team", "organization_name":"Research", "can_top_up":false});
    let balance = parse_account_balance(&ServiceProvider::Redpill, StatusCode::OK, &data)
        .unwrap()
        .unwrap();
    assert_eq!(balance.balance_usd.as_deref(), Some("0"));
    assert_eq!(balance.used_percent, None);
    assert_eq!(balance.resets_at, None);
    let phala = parse_account_balance(&ServiceProvider::Phala, StatusCode::OK,
        &json!({"workspace":{"name":"Research","slug":"phala-research"},"credits":{"balance":"2","granted_balance":"0"}})
    ).unwrap().unwrap();
    assert_eq!(
        top_up_url(
            &ServiceProvider::Phala,
            phala.scope.workspace_slug.as_deref()
        )
        .unwrap(),
        "https://cloud.phala.com/phala-research/billing"
    );
    let plan = parse_account_balance(&ServiceProvider::Phala, StatusCode::OK,
        &json!({"workspace":{"name":"Research","slug":"phala-research"},"credits":{"balance":"2","granted_balance":"0"},
            "funding":"subscription","overflow_to_credits":false,"used_percent":62,"resets_at":"2027-01-04T00:00:00Z","plan_name":"Pro"})
    ).unwrap().unwrap();
    assert_eq!(plan.funding, Some(AccountFunding::Subscription));
    assert_eq!(
        (plan.used_percent, plan.plan_name.as_deref()),
        (Some(62), Some("Pro"))
    );
    assert_eq!(plan.resets_at.as_deref(), Some("2027-01-04T00:00:00Z"));
    assert_eq!((phala.funding, phala.used_percent), (None, None));
    assert!(!balance.can_top_up);
    assert_eq!(
        organization_url(Some("research-team")).unwrap(),
        "https://redpill.ai/orgs/research-team"
    );
    for field in ["organization_id", "organization_slug", "can_top_up"] {
        let mut incomplete = data.clone();
        incomplete.as_object_mut().unwrap().remove(field);
        assert!(
            parse_account_balance(&ServiceProvider::Redpill, StatusCode::OK, &incomplete).is_err()
        );
    }
    assert_eq!(
        top_up_url(
            &ServiceProvider::Redpill,
            balance.scope.organization_slug.as_deref()
        )
        .unwrap(),
        "https://redpill.ai/orgs/research-team/credits"
    );
    for id in [
        None,
        Some(""),
        Some("org_"),
        Some("org_../other"),
        Some("org_test?other"),
    ] {
        assert!(top_up_url(&ServiceProvider::Redpill, id).is_err());
        assert!(top_up_url(&ServiceProvider::Phala, id).is_err());
        assert!(organization_url(id).is_err());
    }
}

#[test]
fn redpill_balance_keeps_credit_balance_and_only_accepts_valid_subscription_usage() {
    let mut data = json!({
        "balance_usd": "12.50", "can_top_up": true, "organization_id": "org_test",
        "organization_slug": "research-team", "organization_name": "Research",
        "used_percent": 0, "resets_at": "2026-11-27T09:00:00Z"
    });
    let parse = |data: &Value| {
        parse_account_balance(&ServiceProvider::Redpill, StatusCode::OK, data)
            .unwrap()
            .unwrap()
    };
    let active = parse(&data);
    assert_eq!(active.balance_usd.as_deref(), Some("12.50"));
    assert_eq!(active.used_percent, Some(0));
    assert_eq!(active.resets_at.as_deref(), Some("2026-11-27T09:00:00Z"));
    assert_eq!(active.plan_name, None);
    data["plan_name"] = json!("Pro");
    assert_eq!(parse(&data).plan_name.as_deref(), Some("Pro"));
    data["used_percent"] = Value::Null;
    data["resets_at"] = Value::Null;
    let inactive = parse(&data);
    assert_eq!(inactive.used_percent, None);
    assert_eq!(inactive.resets_at, None);
    data["used_percent"] = json!(101);
    data["resets_at"] = json!("tomorrow");
    let malformed = parse(&data);
    assert_eq!(malformed.used_percent, None);
    assert_eq!(malformed.resets_at, None);
    assert_eq!(malformed.balance_usd.as_deref(), Some("12.50"));
}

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
    assert!(!balance.subscription_inactive);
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
    assert!(balance.subscription_inactive);
    assert_eq!(balance.used_percent, None);
    assert_eq!(balance.balance_usd, None);
}

#[tokio::test(start_paused = true)]
async fn key_usage_distinguishes_absent_usage_from_failed_refreshes() {
    use agent_bridge::proxy::{ForwardContext, VerifiedResponse, VerifiedService, VerifierRefusal};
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

async fn serve_test_app(app: Router) -> (String, AbortOnDropHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = AbortOnDropHandle::new(tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    }));
    (base, server)
}

fn key_request(installation_id: &str, funding: Option<AccountFunding>) -> KeyRequest<'static> {
    KeyRequest {
        installation_id: installation_id.into(),
        name: "Test",
        workspace_id: 1,
        funding,
        overflow_to_credits: None,
    }
}

#[tokio::test]
async fn redpill_funding_uses_the_same_installation_and_retries_balance_for_legacy_servers() {
    let legacy = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let requests = Arc::new(std::sync::Mutex::new(Vec::new()));
    let app = Router::new().route(
        "/key",
        post({
            let legacy = legacy.clone();
            let requests = requests.clone();
            move |Json(request): Json<Value>| async move {
                let funding = request.get("funding").cloned();
                requests.lock().unwrap().push(request);
                let response = if legacy.load(std::sync::atomic::Ordering::Relaxed) {
                    if funding.is_some() {
                        return (
                            StatusCode::UNPROCESSABLE_ENTITY,
                            Json(json!({"detail": [{"type": "extra_forbidden", "loc": ["body", "funding"]}]})),
                        );
                    }
                    json!({})
                } else {
                    json!({"funding": funding.unwrap_or(json!("subscription"))})
                };
                (StatusCode::OK, Json(response))
            }
        }),
    );
    let (base, _server) = serve_test_app(app).await;
    let client = client().unwrap();
    let key_url = format!("{base}/key");
    let installation_id = Uuid::new_v4().to_string();
    let issue = |funding| {
        issue_redpill_key(
            &client,
            &key_url,
            "test-token",
            key_request(&installation_id, funding),
        )
    };
    use AccountFunding::{Credits, Subscription};
    for (requested, expected) in [
        (None, Subscription),
        (Some(Credits), Credits),
        (Some(Subscription), Subscription),
    ] {
        let result = issue(requested).await.unwrap();
        assert_eq!(issued_funding(&result, requested).unwrap(), Some(expected));
        if requested == Some(Subscription) {
            assert!(issued_funding(&result, Some(Credits)).is_err());
        }
    }

    legacy.store(true, std::sync::atomic::Ordering::Relaxed);
    let legacy_default = issue(None).await.unwrap();
    assert_eq!(issued_funding(&legacy_default, None).unwrap(), None);
    let legacy_credits = issue(Some(AccountFunding::Credits)).await.unwrap();
    assert_eq!(
        issued_funding(&legacy_credits, Some(AccountFunding::Credits)).unwrap(),
        None
    );
    let error = issue(Some(AccountFunding::Subscription)).await.unwrap_err();
    assert!(error
        .to_string()
        .contains("does not support subscription keys"));
    assert!(issued_funding(&legacy_default, Some(AccountFunding::Subscription)).is_err());

    let requests = requests.lock().unwrap();
    assert!(requests
        .iter()
        .all(|request| request["installation_id"] == installation_id));
    assert_eq!(
        requests
            .iter()
            .map(|request| request["funding"].as_str())
            .collect::<Vec<_>>(),
        [
            None,
            Some("credits"),
            Some("subscription"),
            None,
            Some("credits"),
            None,
            Some("subscription")
        ]
    );
}

#[tokio::test]
async fn redpill_balance_use_is_sent_with_subscription_and_dropped_only_when_off_for_legacy_servers(
) {
    let requests = Arc::new(std::sync::Mutex::new(Vec::new()));
    let app = Router::new().route(
        "/key",
        post({
            let requests = requests.clone();
            move |Json(request): Json<Value>| async move {
                let rejected = request.get("overflow_to_credits").is_some();
                requests.lock().unwrap().push(request);
                if rejected {
                    return (
                        StatusCode::UNPROCESSABLE_ENTITY,
                        Json(json!({"detail": [{"type": "extra_forbidden", "loc": ["body", "overflow_to_credits"]}]})),
                    );
                }
                (StatusCode::OK, Json(json!({"funding": "subscription"})))
            }
        }),
    );
    let (base, _server) = serve_test_app(app).await;
    let client = client().unwrap();
    let key_url = format!("{base}/key");
    let issue = |overflow_to_credits| {
        issue_redpill_key(
            &client,
            &key_url,
            "test-token",
            KeyRequest {
                overflow_to_credits,
                ..key_request("installation", Some(AccountFunding::Subscription))
            },
        )
    };
    issue(Some(false)).await.unwrap();
    let error = issue(Some(true)).await.unwrap_err();
    assert!(error.to_string().contains("does not support balance use"));
    assert_eq!(
        requests
            .lock()
            .unwrap()
            .iter()
            .map(|request| request.get("overflow_to_credits").cloned())
            .collect::<Vec<_>>(),
        [Some(json!(false)), None, Some(json!(true))]
    );
}

#[tokio::test]
async fn redpill_does_not_retry_balance_without_funding_for_other_key_errors() {
    let cases = [
        (
            StatusCode::FORBIDDEN,
            json!({"error": "keys_permission_required"}),
            "grant key-management permission",
        ),
        (StatusCode::TOO_MANY_REQUESTS, Value::Null, "HTTP 429"),
        (
            StatusCode::UNPROCESSABLE_ENTITY,
            json!([{"type": "extra_forbidden", "loc": ["body", "workspace_id"]}]),
            "HTTP 422",
        ),
        (
            StatusCode::UNPROCESSABLE_ENTITY,
            json!([{"type": "literal_error", "loc": ["body", "funding"]}]),
            "HTTP 422",
        ),
    ];
    let client = client().unwrap();
    let installation_id = Uuid::new_v4().to_string();
    for (status, detail, expected_error) in cases {
        let (base, _server) = serve_test_app(Router::new().route(
            "/key",
            post(move |Json(request): Json<Value>| async move {
                if request.get("funding").is_none() {
                    return (StatusCode::OK, Json(json!({"funding": "subscription"})));
                }
                assert_eq!(request["funding"], "credits");
                (status, Json(json!({"detail": detail})))
            }),
        ))
        .await;
        let error = issue_redpill_key(
            &client,
            &format!("{base}/key"),
            "test-token",
            key_request(&installation_id, Some(AccountFunding::Credits)),
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains(expected_error), "{error}");
    }
}

#[tokio::test]
async fn failed_authorization_is_terminal_and_repeatable() {
    let profile = ConfidentialProfileInput {
        id: "profile-test".into(),
        name: "Phala".into(),
        provider: ServiceProvider::Phala,
        remote_url: "https://rapid.inference.phala.com".into(),
    };
    let presentation = LoginPresentation {
        id: "login-test".into(),
        url: "https://cloud.phala.com/cli/verify".into(),
        user_code: None,
    };
    let mut pending = PendingLogin::new(
        presentation,
        profile,
        tokio::spawn(async { Err("Authorization was declined".into()) }),
    );
    let error = timeout(Duration::from_secs(5), async {
        loop {
            match pending.poll("login-test").await {
                Err(error) => break error,
                Ok(_) => tokio::task::yield_now().await,
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(error.to_string(), "Authorization was declined");
    assert_eq!(pending.poll("login-test").await.unwrap_err(), error);
    assert!(!pending.is_active());
    pending.cancel().await.unwrap();
}

#[tokio::test]
async fn redpill_requires_an_explicit_accessible_workspace() {
    let profile = ConfidentialProfileInput {
        id: "profile-test".into(),
        name: "RedPill".into(),
        provider: ServiceProvider::Redpill,
        remote_url: "https://rapid.api.redpill.ai".into(),
    };
    let authorization = Authorization::Redpill {
        access_token: "must-not-be-sent".into(),
        details: AccountLoginDetails {
            auth: ProfileAuth::OAuth {
                account_id: "user_test".into(),
                account_name: None,
                images: None,
                scope: None,
                funding: None,
                overflow_to_credits: None,
            },
            workspaces: vec![AccountWorkspace {
                id: 7,
                name: "Research".into(),
                is_default: false,
            }],
        },
    };
    for selection in [None, Some(999)] {
        let result = authorization
            .issue(&profile, &profile.id, selection, None, None)
            .await;
        assert_eq!(
            result.err().unwrap(),
            crate::Error::refused(Text::AccountWorkspaceMissing)
        );
    }
}

#[test]
fn workspace_and_balance_responses_are_validated() {
    let valid = AccountWorkspace {
        id: 7,
        name: "Research".into(),
        is_default: false,
    };
    assert!(validate_workspaces(std::slice::from_ref(&valid)).is_ok());
    assert!(validate_workspaces(&[valid.clone(), valid]).is_err());
    assert!(validate_workspaces(&[]).is_err());
    for value in ["NaN", "inf", "not-a-number"] {
        assert!(amount(&json!({"balance": value}), "balance").is_err());
    }
    assert_eq!(
        amount(&json!({"balance": "-1.25"}), "balance").unwrap(),
        "-1.25"
    );
}

pub(crate) fn valid() -> SystemTime {
    SystemTime::now() + Duration::from_secs(900)
}

fn broken_answer() -> axum::response::Response {
    axum::response::Response::new(axum::body::Body::from_stream(futures_util::stream::once(
        async { Err::<String, _>(std::io::Error::other("broken")) },
    )))
}

/// A Phala device authorization mock whose token endpoint answers `errors`
/// in order (`detail.error`, as Phala nests them), then issues a key. At
/// `"broken"` the connection ends during the answer; a status is a server error
/// without JSON that asks for a pause of 45 seconds.
async fn phala_mock(
    errors: &'static [&'static str],
) -> (
    String,
    Arc<std::sync::atomic::AtomicUsize>,
    AbortOnDropHandle<std::io::Result<()>>,
) {
    use axum::{response::IntoResponse, routing::post, Json};
    use std::sync::atomic::{AtomicUsize, Ordering};
    let calls = Arc::new(AtomicUsize::new(0));
    let token_calls = calls.clone();
    let tokens = post(move |Json(body): Json<Value>| {
        let calls = token_calls.clone();
        async move {
            assert_eq!(body["device_code"], "test-device");
            assert_eq!(
                body["grant_type"],
                "urn:ietf:params:oauth:grant-type:device_code"
            );
            match errors.get(calls.fetch_add(1, Ordering::SeqCst)) {
                Some(&"broken") => broken_answer(),
                Some(status) if status.parse::<StatusCode>().is_ok() => (
                    status.parse::<StatusCode>().unwrap(),
                    [("retry-after", "45")],
                    "<html>",
                )
                    .into_response(),
                Some(error) => (
                    StatusCode::BAD_REQUEST,
                    Json(json!({"detail":{"error":error}})),
                )
                    .into_response(),
                None => Json(json!({"access_token":"sk-test-credential"})).into_response(),
            }
        }
    });
    let lookups = Arc::new(AtomicUsize::new(0));
    let app = Router::new()
        .route("/api/v1/auth/device/token", tokens)
        .route(
            "/api/v1/private_ai/self",
            get(move |headers: HeaderMap| async move {
                assert_eq!(headers["authorization"], "Bearer sk-test-credential");
                if errors.contains(&"broken") && lookups.fetch_add(1, Ordering::SeqCst) == 0 {
                    return broken_answer();
                }
                Json(json!({"user":{"id":"usr_1","username":"alice"},"funding":"credits","workspace":{"name":"Research","slug":"research-team"}})).into_response()
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = AbortOnDropHandle::new(tokio::spawn(
        async move { axum::serve(listener, app).await },
    ));
    (base, calls, server)
}

#[tokio::test]
async fn phala_polling_uses_the_device_authorization_contract() {
    let (base, calls, _server) = phala_mock(&["authorization_pending"]).await;
    let credential = phala(
        client().unwrap(),
        "test-device".into(),
        0,
        valid(),
        &Making::default(),
        &base,
    )
    .await
    .unwrap();
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 2);
    assert!(
        matches!(credential.auth, ProfileAuth::OAuth { ref account_id, funding: Some(AccountFunding::Credits), .. } if account_id == "usr_1")
    );
}

// The paused clock skips the polling sleeps. Polling ends before the metadata
// request and the client has no timeouts, so no timer can fire during I/O.
#[tokio::test(start_paused = true)]
async fn phala_slow_down_adds_five_seconds_to_later_polls() {
    let (base, calls, _server) = phala_mock(&["slow_down", "access_denied"]).await;
    let started = Instant::now();
    let error = approved_key(
        &Client::new(),
        "test-device".into(),
        0,
        valid(),
        &Making::default(),
        &base,
    )
    .await
    .err()
    .unwrap();
    assert_eq!(error, crate::Error::account(Text::AccountDeclined));
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 2);
    // RFC 8628 §3.5.
    assert!(started.elapsed() >= Duration::from_secs(5));
}

#[tokio::test]
async fn phala_sign_in_survives_broken_connections() {
    let (base, calls, _server) = phala_mock(&["broken", "authorization_pending", "broken"]).await;
    phala(
        client().unwrap(),
        "test-device".into(),
        0,
        valid(),
        &Making::default(),
        &base,
    )
    .await
    .unwrap();
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 4);
}

#[tokio::test(start_paused = true)]
async fn phala_pauses_grow_while_connections_break() {
    let (base, _, _server) =
        phala_mock(&["broken", "broken", "broken", "broken", "access_denied"]).await;
    let started = Instant::now();
    let error = approved_key(
        &Client::new(),
        "test-device".into(),
        5,
        valid(),
        &Making::default(),
        &base,
    )
    .await
    .err()
    .unwrap();
    assert_eq!(error, crate::Error::account(Text::AccountDeclined));
    assert_eq!(started.elapsed().as_secs(), 5 + 10 + 20 + 30 + 30);
}

#[tokio::test(start_paused = true)]
async fn phala_asks_again_only_after_temporary_server_errors() {
    let (base, _, _server) = phala_mock(&["503", "temporarily_unavailable", "500"]).await;
    let started = Instant::now();
    let error = approved_key(
        &Client::new(),
        "test-device".into(),
        5,
        valid(),
        &Making::default(),
        &base,
    )
    .await
    .err()
    .unwrap();
    assert!(error.to_string().contains("HTTP 500"), "{error}");
    // `Retry-After`, then the doubled interval's next step.
    assert_eq!(started.elapsed().as_secs(), 5 + 45 + 20);
}

#[tokio::test]
async fn phala_names_a_key_whose_answer_was_lost() {
    let lost = "Account: Sign-in was approved, but the answer was lost.";
    for (answers, expires, message) in [
        (&["broken", "expired_token"][..], valid(), lost),
        // Pending while the poll whose answer was lost still made the key.
        (
            &["broken", "authorization_pending", "expired_token"],
            valid(),
            lost,
        ),
        // The code can have expired while the computer slept.
        (
            &["broken", "expired_token"],
            SystemTime::now(),
            "Account: Authorization expired",
        ),
    ] {
        let (base, _, _server) = phala_mock(answers).await;
        let error = approved_key(
            &client().unwrap(),
            "test-device".into(),
            0,
            expires,
            &Making::default(),
            &base,
        )
        .await
        .err()
        .unwrap();
        assert!(error.to_string().starts_with(message), "{error}");
    }
}

/// Not the text of a lost answer: the app has this key, and ends it itself.
#[tokio::test]
async fn phala_says_when_the_account_stays_unknown() {
    let key = || async { axum::Json(json!({"access_token":"sk-test-credential"})) };
    let app = Router::new()
        .route("/api/v1/auth/device/token", axum::routing::post(key))
        .route(
            "/api/v1/private_ai/self",
            get(|| async { StatusCode::SERVICE_UNAVAILABLE }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let _server = AbortOnDropHandle::new(tokio::spawn(
        async move { axum::serve(listener, app).await },
    ));
    let expires = SystemTime::now() + Duration::from_secs(2);
    let error = phala(
        client().unwrap(),
        "test-device".into(),
        0,
        expires,
        &Making::default(),
        &base,
    )
    .await
    .err()
    .unwrap();
    assert_eq!(error, crate::Error::account(Text::AccountUnread));
}

#[tokio::test]
async fn phala_stops_asking_at_expiry_and_on_cancel() {
    let (base, calls, _server) = phala_mock(&["broken"; 100]).await;
    let error = phala(
        client().unwrap(),
        "test-device".into(),
        1,
        SystemTime::now() + Duration::from_secs(2),
        &Making::default(),
        &base,
    )
    .await
    .err()
    .unwrap();
    assert_eq!(error, crate::Error::account(Text::AccountExpired));
    let asked = calls.load(std::sync::atomic::Ordering::SeqCst);

    let worker = tokio::spawn(async move {
        phala(
            client()?,
            "test-device".into(),
            1,
            valid(),
            &Making::default(),
            &base,
        )
        .await
        .map(Authorization::Inference)
    });
    let task = worker.abort_handle();
    let pending = PendingLogin::new(
        LoginPresentation {
            id: "login-test".into(),
            url: "https://cloud.phala.com/cli/verify".into(),
            user_code: None,
        },
        ConfidentialProfileInput {
            id: "profile-test".into(),
            name: "Phala".into(),
            provider: ServiceProvider::Phala,
            remote_url: "https://rapid.inference.phala.com".into(),
        },
        worker,
    );
    timeout(Duration::from_secs(10), async {
        while calls.load(std::sync::atomic::Ordering::SeqCst) == asked {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        drop(pending);
        while !task.is_finished() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
}

#[test]
fn structured_account_errors_survive_the_management_boundary_without_raw_details() {
    let error = account_error(
        StatusCode::FORBIDDEN,
        &json!({"detail":{"error":"device_disabled","internal":"secret-do-not-show"}}),
    );
    let public = desktop_core::protocol::Error::from(error);
    assert_eq!(public.code, desktop_core::protocol::ErrorCode::AccountError);
    assert!(public.message.contains("disabled"));
    assert!(!public.message.contains("secret"));
}

#[test]
fn authorization_urls_cannot_redirect_credentials_to_another_origin() {
    for url in [
        "http://clerk.redpill.ai/oauth/token",
        "https://clerk.redpill.ai.attacker.invalid/oauth/token",
        "https://user@clerk.redpill.ai/oauth/token",
        "https://clerk.redpill.ai/oauth/token#fragment",
    ] {
        assert!(trusted_url(url, ISSUER).is_err());
    }
    assert!(trusted_url("https://clerk.redpill.ai/oauth/token", ISSUER).is_ok());
}

#[test]
fn discovery_without_device_authorization_fails_closed() {
    let mut discovery = json!({"issuer":ISSUER,"grant_types_supported":["authorization_code","urn:ietf:params:oauth:grant-type:device_code"],"token_endpoint_auth_methods_supported":["none"]});
    assert!(validate_discovery(&discovery).is_ok());
    discovery["grant_types_supported"] = json!(["authorization_code"]);
    assert!(validate_discovery(&discovery).is_err());
}

/// A Clerk stand-in: device authorization, then one pending poll before the
/// token, or the token endpoint's `rejection` on every poll.
async fn device_server(rejection: Option<&'static str>) -> (String, AbortOnDropHandle<()>) {
    use axum::{routing::post, Form, Json};
    use std::sync::atomic::{AtomicUsize, Ordering};
    type Fields = Form<std::collections::HashMap<String, String>>;
    let polls = Arc::new(AtomicUsize::new(0));
    let app = Router::new()
        .route(
            "/oauth/device_authorization",
            post(|Form(form): Fields| async move {
                assert_eq!(form["client_id"], REDPILL_CLIENT_ID);
                assert_eq!(form["scope"], "openid profile user:org:read");
                Json(json!({
                    "device_code": "device-secret", "user_code": "ABCD-EFGH",
                    "verification_uri": "https://accounts.redpill.ai/device",
                    "verification_uri_complete": "https://accounts.redpill.ai/device?user_code=ABCD-EFGH",
                    "expires_in": 600, "interval": 1
                }))
            }),
        )
        .route(
            "/oauth/token",
            post(move |Form(form): Fields| {
                let poll = polls.fetch_add(1, Ordering::SeqCst);
                async move {
                    assert_eq!(form["grant_type"], "urn:ietf:params:oauth:grant-type:device_code");
                    assert_eq!(form["client_id"], REDPILL_CLIENT_ID);
                    assert_eq!(form["device_code"], "device-secret");
                    let error = rejection.or((poll == 0).then_some("authorization_pending"));
                    match error {
                        Some(error) => (
                            StatusCode::BAD_REQUEST,
                            Json(json!({"error": error, "error_description": "secret-detail"})),
                        ),
                        None => (
                            StatusCode::OK,
                            Json(json!({"access_token": "clerk-access", "token_type": "Bearer", "expires_in": 60})),
                        ),
                    }
                }
            }),
        )
        .route(
            "/oauth/userinfo",
            get(|headers: HeaderMap| async move {
                assert_eq!(headers["authorization"], "Bearer clerk-access");
                Json(json!({"sub": "user_alice"}))
            }),
        )
        .route(
            "/api/oauth/account",
            get(|| async {
                Json(json!({
                    "user_id": "user_alice", "user_name": "Alice",
                    "organization_id": "org_test", "organization_slug": "research", "organization_name": "Research",
                    "workspaces": [{"id": 7, "name": "Default", "is_default": true}]
                }))
            }),
        );
    serve_test_app(app).await
}

fn device_client(base: &str) -> RedpillClient {
    redpill_client(
        DeviceAuthorizationUrl::new(format!("{base}/oauth/device_authorization")).unwrap(),
        TokenUrl::new(format!("{base}/oauth/token")).unwrap(),
    )
}

#[tokio::test]
async fn redpill_device_flow_polls_until_the_user_approves() {
    let (base, _server) = device_server(None).await;
    let client = client().unwrap();
    let oauth = device_client(&base);
    let device = device_authorization(&client, &oauth).await.unwrap();
    assert_eq!(device.user_code().secret(), "ABCD-EFGH");
    let authorization = redpill(
        &client,
        &oauth,
        &device,
        &format!("{base}/oauth/userinfo"),
        &format!("{base}/api/oauth/account"),
    )
    .await
    .unwrap();
    let Authorization::Redpill {
        access_token,
        details,
    } = authorization
    else {
        panic!("Expected a RedPill authorization")
    };
    assert_eq!(access_token, "clerk-access");
    assert_eq!(details.workspaces[0].id, 7);
}

#[tokio::test]
async fn redpill_device_errors_never_echo_the_response() {
    for (rejection, message) in [
        ("access_denied", "Account: Authorization was declined."),
        ("invalid_grant", "Account: Service rejected the request"),
    ] {
        let (base, _server) = device_server(Some(rejection)).await;
        let client = client().unwrap();
        let oauth = device_client(&base);
        let device = device_authorization(&client, &oauth).await.unwrap();
        let error = redpill(&client, &oauth, &device, &base, &base)
            .await
            .err()
            .unwrap()
            .to_string();
        assert!(error.starts_with(message), "{error}");
        assert!(!error.contains("secret"));
    }
}

#[test]
fn account_errors_name_what_the_user_can_do() {
    let cases = [
        ("org_required", "Select an organization on the sign-in page and try again."),
        ("keys_permission_required", "Your organization must grant key-management permission before you can sign in."),
        ("organization_permission_required", "Your organization must grant key-management permission before you can sign in."),
        ("rate_limited", "Balance refresh is temporarily limited. Try again in a minute."),
        ("balance_unavailable", "Balance is temporarily unavailable. Try refreshing later."),
        ("billing_permission_required", "Your account does not have permission to view this balance."),
        ("account_mapping_conflict", "Account setup conflicts with an existing account. Contact RedPill support."),
        ("account_setup_unavailable", "Account setup is temporarily unavailable. Try signing in again."),
        ("account_service_unavailable", "Account setup is temporarily unavailable. Try signing in again."),
        ("organization_unavailable", "Account setup is temporarily unavailable. Try signing in again."),
        ("authorization_unavailable", "Account setup is temporarily unavailable. Try signing in again."),
        ("device_disabled", "This device key was disabled. Manage it in RedPill Keys before signing in again."),
        ("subscription_personal_org_only", "Subscriptions work only in your personal organization. Choose Balance or switch to your personal organization."),
        ("device_migration_required", "This device credential needs repair in RedPill Keys."),
        ("device_credential_mismatch", "This device credential needs repair in RedPill Keys."),
        ("invalid_authorization", "Your authorization is no longer valid. Sign in again."),
        ("invalid_identity", "Your authorization is no longer valid. Sign in again."),
        ("credentials_required", "Your authorization is no longer valid. Sign in again."),
        ("device_unavailable", "Your authorization is no longer valid. Sign in again."),
        ("key_store_unavailable", "The credential service is unavailable. Retry saving; your previous credential is unchanged."),
        ("account_unavailable", "This account is unavailable. Contact your organization administrator."),
        ("not_available", "Account sign-in is not enabled for this provider."),
        ("access_denied", "Authorization was declined."),
        ("expired_token", "Authorization expired; sign in again."),
        ("unknown_code", "Service rejected the request (HTTP 400). Retry or contact support."),
    ];
    for (code, message) in cases {
        for data in [
            json!({ "error": code }),
            json!({ "detail": { "error": code } }),
        ] {
            let error = protocol::Error::from(account_error(StatusCode::BAD_REQUEST, &data));
            assert_eq!(error.code, protocol::ErrorCode::AccountError, "{data}");
            assert_eq!(error.message, format!("Account: {message}"), "{data}");
            assert!(error.message_code.is_some(), "{data}");
        }
    }
    assert_eq!(
        account_error(StatusCode::BAD_GATEWAY, &json!({})).to_string(),
        "Account: Service rejected the request (HTTP 502). Retry or contact support."
    );
}

/// Phala's server answers 200 also for a key that it does not end. RedPill's answer is enough,
/// and an ended key gets a 403 there.
#[tokio::test]
async fn a_key_has_ended_only_when_the_provider_says_so() {
    use axum::routing::post;
    use std::sync::atomic::{AtomicBool, Ordering};
    let (ends, ended) = (
        Arc::new(AtomicBool::new(false)),
        Arc::new(AtomicBool::new(false)),
    );
    let (will, done, gone) = (ends.clone(), ended.clone(), ended);
    let app = Router::new()
        .route(
            "/key",
            axum::routing::delete(|| async { StatusCode::NO_CONTENT }),
        )
        .route(
            "/away",
            axum::routing::delete(|| async { StatusCode::SERVICE_UNAVAILABLE }),
        )
        .route(
            "/oauth/revoke",
            post(move |body: String| async move {
                assert_eq!(body, "token=sk-test");
                done.store(will.load(Ordering::SeqCst), Ordering::SeqCst);
                Json(json!({"revoked": true}))
            }),
        )
        .route(
            "/self",
            get(move || async move {
                if gone.load(Ordering::SeqCst) {
                    StatusCode::UNAUTHORIZED
                } else {
                    StatusCode::OK
                }
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let _server = AbortOnDropHandle::new(tokio::spawn(
        async move { axum::serve(listener, app).await },
    ));
    let end = || {
        let http = client().unwrap();
        end_at(
            http.post(format!("{base}/oauth/revoke"))
                .form(&[("token", "sk-test")]),
            Some(http.get(format!("{base}/self"))),
        )
    };
    assert!(end().await.is_err());
    ends.store(true, Ordering::SeqCst);
    assert!(end().await.is_ok());
    let redpill = |path| end_at(client().unwrap().delete(format!("{base}/{path}")), None);
    assert!(redpill("key").await.is_ok());
    assert!(redpill("away").await.is_err());
}

/// A sign-in at a Phala that answers with `app`.
pub(crate) fn phala_login(base: String, expires: SystemTime) -> PendingLogin {
    let api = base.clone();
    let making = Making::default();
    let seen = making.clone();
    let worker = tokio::spawn(async move {
        phala(
            client().unwrap(),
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
    let profile = ConfidentialProfileInput {
        id: "chat".into(),
        name: "Chat".into(),
        provider: ServiceProvider::Phala,
        remote_url: String::new(),
    };
    PendingLogin {
        making,
        phala: api,
        ..PendingLogin::new(presentation, profile, worker)
    }
}

/// Phala has made the key by then, and only its owner can end it.
#[tokio::test]
async fn a_key_that_comes_after_the_cancel_or_without_an_account_is_not_lost() {
    use axum::routing::post;
    let key = || Some((ServiceProvider::Phala, "sk-test-credential".to_owned()));
    let made = || Json(json!({"access_token": "sk-test-credential"}));
    let app = |token| {
        Router::new()
            .route("/api/v1/auth/device/token", token)
            .route(
                "/api/v1/private_ai/self",
                get(|| async { StatusCode::SERVICE_UNAVAILABLE }),
            )
    };
    let (base, _server) = serve_test_app(app(post(move || async move { made() }))).await;
    let mut pending = phala_login(base, SystemTime::now() + Duration::from_secs(1));
    while matches!(pending.poll("login").await, Ok(None)) {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(pending.poll("login").await.is_err());
    assert_eq!(pending.unused_key().await, key());

    // The request is on its way when the user cancels.
    let (asked, answer) = (
        Arc::new(tokio::sync::Notify::new()),
        Arc::new(tokio::sync::Notify::new()),
    );
    let (tells, waits) = (asked.clone(), answer.clone());
    let token = post(move || async move {
        tells.notify_one();
        waits.notified().await;
        made()
    });
    let (base, _server) = serve_test_app(app(token)).await;
    let pending = phala_login(base, valid());
    asked.notified().await;
    let cancelled = tokio::spawn(pending.unused_key());
    tokio::task::yield_now().await;
    answer.notify_one();
    assert_eq!(cancelled.await.unwrap(), key());

    // Phala is away and asked for a long pause, which the cancel does not wait for.
    let (base, calls, _server) = phala_mock(&["503"]).await;
    let pending = phala_login(base, valid());
    while calls.load(std::sync::atomic::Ordering::SeqCst) == 0 {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let cancelled = timeout(Duration::from_secs(5), pending.unused_key()).await;
    assert_eq!(cancelled.unwrap(), None);

    // Nobody agreed, and it is not asked again.
    let (base, calls, _server) = phala_mock(&["authorization_pending"; 64]).await;
    let pending = phala_login(base, valid());
    assert_eq!(pending.unused_key().await, None);
    let asked = calls.load(std::sync::atomic::Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), asked);
}

#[test]
fn no_profile_can_have_the_installation_of_the_chat() {
    assert!(desktop_core::config::validate_profile_id("chat").is_ok());
    assert!(desktop_core::config::validate_profile_id(CHAT_INSTALLATION).is_err());
}
