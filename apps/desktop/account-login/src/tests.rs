use super::{test_support::*, *};
use std::sync::Arc;

use axum::{
    http::HeaderMap,
    routing::{get, post},
    Json, Router,
};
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
fn billing_permissions_hide_denied_balances_and_name_the_organization() {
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
        phala.scope.workspace_slug.as_deref(),
        Some("phala-research")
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
    for field in ["organization_id", "organization_slug", "can_top_up"] {
        let mut incomplete = data.clone();
        incomplete.as_object_mut().unwrap().remove(field);
        assert!(
            parse_account_balance(&ServiceProvider::Redpill, StatusCode::OK, &incomplete).is_err()
        );
    }
    let organization = balance.scope.organization_slug;
    assert_eq!(organization.as_deref(), Some("research-team"));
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
    assert_eq!(
        error,
        crate::Error::Account(Reason::ServerWithoutSubscriptionKeys)
    );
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
    assert_eq!(
        error,
        crate::Error::Account(Reason::ServerWithoutBalanceUse)
    );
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
            Reason::KeysPermissionRequired,
        ),
        (
            StatusCode::TOO_MANY_REQUESTS,
            Value::Null,
            Reason::Rejected { status: 429 },
        ),
        (
            StatusCode::UNPROCESSABLE_ENTITY,
            json!([{"type": "extra_forbidden", "loc": ["body", "workspace_id"]}]),
            Reason::Rejected { status: 422 },
        ),
        (
            StatusCode::UNPROCESSABLE_ENTITY,
            json!([{"type": "literal_error", "loc": ["body", "funding"]}]),
            Reason::Rejected { status: 422 },
        ),
    ];
    let client = client().unwrap();
    let installation_id = Uuid::new_v4().to_string();
    for (status, detail, reason) in cases {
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
        assert_eq!(error, crate::Error::Account(reason));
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
            .issue(&profile, || Ok(Uuid::nil()), selection, None, None)
            .await;
        assert_eq!(
            result.err().unwrap(),
            crate::Error::Refused(Reason::WorkspaceMissing)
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

fn broken_answer() -> axum::response::Response {
    axum::response::Response::new(axum::body::Body::from_stream(futures_util::stream::once(
        async { Err::<String, _>(std::io::Error::other("broken")) },
    )))
}

fn phala_self(billing: Value) -> Value {
    let mut data = json!({
        "user": {"username": "alice"},
        "workspace": {"name": "Research", "slug": "research-team"},
        "credits": {"balance": "12.5", "granted_balance": "3"},
    });
    data.as_object_mut()
        .unwrap()
        .extend(billing.as_object().unwrap().clone());
    data
}

/// A Phala device authorization mock whose token endpoint answers `errors`
/// in order (`detail.error`, as Phala nests them), then issues a key whose
/// `GET /api/v1/private_ai/self` answers `key_self`. At `"broken"` the connection
/// ends during the answer; a status is a server error without JSON that asks for a
/// pause of 45 seconds.
async fn phala_mock(
    errors: &'static [&'static str],
    key_self: Value,
) -> (
    String,
    Arc<std::sync::atomic::AtomicUsize>,
    AbortOnDropHandle<std::io::Result<()>>,
) {
    phala_server(errors, phala_self_route(key_self)).await
}

fn phala_self_route(key_self: Value) -> axum::routing::MethodRouter {
    get(move |headers: HeaderMap| async move {
        assert_eq!(headers["authorization"], "Bearer sk-test-credential");
        Json(key_self)
    })
}

async fn phala_server(
    errors: &'static [&'static str],
    key_self: axum::routing::MethodRouter,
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
            assert_eq!(body["client_id"], "test-app");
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
    let app = Router::new()
        .route("/api/v1/auth/device/token", tokens)
        .route("/api/v1/private_ai/self", key_self);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = AbortOnDropHandle::new(tokio::spawn(
        async move { axum::serve(listener, app).await },
    ));
    (base, calls, server)
}

/// Waits for none of its pauses.
fn counting() -> Making {
    Making {
        only_counted: true,
        ..Making::default()
    }
}

/// Lets `time` pass at once, while the server holds its answer. The clock is paused only
/// for the jump: while the runtime waits for a socket, a paused one moves to the next timer.
async fn jump(time: Duration) {
    tokio::time::pause();
    tokio::time::advance(time).await;
    tokio::time::resume();
}

/// The whole sign-in, with a quarter of an hour for it.
async fn signed_in(client: Client, interval: u64, base: &str) -> Result<Credential, Error> {
    let making = counting();
    let device = "test-device".into();
    phala(client, "test-app", device, interval, valid(), &making, base).await
}

#[tokio::test]
async fn phala_polling_uses_the_device_authorization_contract() {
    let (base, calls, _server) =
        phala_mock(&["authorization_pending"], phala_self(json!({}))).await;
    let credential = signed_in(client().unwrap(), 0, &base).await.unwrap();
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 2);
    // An older Phala server reports no billing method; none is assumed.
    assert!(matches!(
        credential.auth,
        ProfileAuth::OAuth { ref account_id, funding: None, overflow_to_credits: None, .. }
            if account_id == "alice"
    ));
}

#[tokio::test]
async fn phala_login_saves_the_billing_method_chosen_on_the_approval_page() {
    for (billing, funding, overflow) in [
        (
            json!({"funding": "subscription", "overflow_to_credits": false, "plan_name": "Pro"}),
            Some(AccountFunding::Subscription),
            Some(false),
        ),
        (
            json!({"funding": "subscription", "overflow_to_credits": true}),
            Some(AccountFunding::Subscription),
            Some(true),
        ),
        // Balance use applies only to a subscription key.
        (
            json!({"funding": "credits", "overflow_to_credits": true}),
            Some(AccountFunding::Credits),
            None,
        ),
        (json!({"funding": "free"}), None, None),
    ] {
        let (base, _, _server) = phala_mock(&[], phala_self(billing.clone())).await;
        let credential = signed_in(client().unwrap(), 0, &base).await.unwrap();
        let ProfileAuth::OAuth {
            funding: saved,
            overflow_to_credits,
            scope,
            ..
        } = credential.auth
        else {
            panic!("{billing}");
        };
        assert_eq!(
            (saved, overflow_to_credits),
            (funding, overflow),
            "{billing}"
        );
        assert_eq!(
            scope.unwrap().workspace_slug.as_deref(),
            Some("research-team")
        );
    }
}

// Cloud spends the approval when it returns the key, so only the metadata read
// may repeat.
#[tokio::test]
async fn phala_keeps_the_issued_key_while_its_metadata_is_late_or_has_no_slug() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::Notify;
    for (first_delay, first_status, expected_reads) in [
        // Cloud may take this long, so the first read is still waited for.
        (20, StatusCode::OK, 1),
        (600, StatusCode::OK, 2),
        (0, StatusCode::BAD_GATEWAY, 2),
        (0, StatusCode::TOO_MANY_REQUESTS, 2),
    ] {
        let reads = Arc::new(AtomicUsize::new(0));
        let (asked, answer) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
        let (counted, arrived, ready) = (reads.clone(), asked.clone(), answer.clone());
        let mut data = phala_self(json!({"funding": "subscription"}));
        data["workspace"]["slug"] = Value::Null;
        let (base, mints, _server) = phala_server(
            &[],
            get(move || async move {
                let first = counted.fetch_add(1, Ordering::SeqCst) == 0;
                if first && first_delay > 0 {
                    arrived.notify_one();
                    ready.notified().await;
                }
                // A proxy's error page is not JSON.
                if first && !first_status.is_success() {
                    (first_status, "unavailable".to_owned())
                } else {
                    (StatusCode::OK, data.to_string())
                }
            }),
        )
        .await;
        let login = tokio::spawn(async move { signed_in(Client::new(), 0, &base).await });
        if first_delay > 0 {
            asked.notified().await;
            jump(Duration::from_secs(first_delay)).await;
            // A read that was given up gets no answer.
            if expected_reads == 1 {
                answer.notify_one();
            }
        }
        let credential = login.await.unwrap().unwrap();
        assert_eq!(credential.key, "sk-test-credential");
        let case = format!("{first_delay} {first_status}");
        assert_eq!(mints.load(Ordering::SeqCst), 1, "{case}");
        assert_eq!(reads.load(Ordering::SeqCst), expected_reads, "{case}");
        let ProfileAuth::OAuth { scope, funding, .. } = credential.auth else {
            panic!("expected an account");
        };
        assert_eq!(funding, Some(AccountFunding::Subscription));
        let scope = scope.unwrap();
        assert_eq!(scope.workspace.as_deref(), Some("Research"));
        assert!(scope.workspace_slug.is_none());
    }
}

#[tokio::test]
async fn phala_metadata_refusals_end_the_sign_in() {
    let (base, mints, _server) = phala_server(
        &[],
        get(|| async { (StatusCode::UNAUTHORIZED, Json(json!({}))) }),
    )
    .await;
    let error = signed_in(Client::new(), 0, &base).await.err().unwrap();
    assert_eq!(error, crate::Error::Account(Reason::PhalaKeyRefused));
    assert_eq!(mints.load(std::sync::atomic::Ordering::SeqCst), 1);
}

#[test]
fn phala_balance_reports_the_key_plan_only_when_known() {
    let parse = |billing: Value| {
        parse_account_balance(
            &ServiceProvider::Phala,
            StatusCode::OK,
            &phala_self(billing),
        )
        .unwrap()
        .unwrap()
    };
    let legacy = parse(json!({}));
    assert_eq!(legacy.balance_usd.as_deref(), Some("12.5"));
    assert_eq!(legacy.granted_usd.as_deref(), Some("3"));
    assert!(legacy.funding.is_none() && legacy.used_percent.is_none());
    assert!(legacy.subscription_inactive.is_none());
    let mut without_slug = phala_self(json!({}));
    without_slug["workspace"]["slug"] = Value::Null;
    let without_slug =
        parse_account_balance(&ServiceProvider::Phala, StatusCode::OK, &without_slug)
            .unwrap()
            .unwrap();
    assert_eq!(without_slug.balance_usd.as_deref(), Some("12.5"));
    assert!(without_slug.scope.workspace_slug.is_none());

    let active = parse(json!({
        "funding": "subscription", "overflow_to_credits": false, "used_percent": 42,
        "resets_at": "2026-12-21T00:00:00Z", "plan_name": "Pro", "subscription_inactive": false,
    }));
    assert_eq!(active.funding, Some(AccountFunding::Subscription));
    assert_eq!(active.overflow_to_credits, Some(false));
    assert_eq!(active.subscription_inactive, Some(false));
    assert_eq!(active.used_percent, Some(42));
    assert_eq!(active.resets_at.as_deref(), Some("2026-12-21T00:00:00Z"));
    assert_eq!(active.plan_name.as_deref(), Some("Pro"));
    // The workspace balance stays visible for Balance use beyond the plan.
    assert_eq!(active.balance_usd.as_deref(), Some("12.5"));

    let inactive = parse(json!({
        "funding": "subscription", "used_percent": 100, "resets_at": "2026-12-21T00:00:00Z",
        "plan_name": "Pro", "subscription_inactive": true,
    }));
    assert_eq!(inactive.subscription_inactive, Some(true));
    assert!(inactive.used_percent.is_none() && inactive.resets_at.is_none());

    let limited = parse(json!({"funding": "subscription", "used_percent": 100}));
    assert_eq!(limited.used_percent, Some(100));
    assert!(limited.subscription_inactive.is_none());
    // Unknown is left out of the management API rather than sent as false.
    assert!(serde_json::to_value(&limited)
        .unwrap()
        .get("subscriptionInactive")
        .is_none());

    // Unknown or malformed values stay unknown rather than guessed.
    let malformed = parse(json!({
        "funding": "subscription", "overflow_to_credits": "yes", "used_percent": 101,
        "resets_at": "2026-12-21T08:00:00+08:00", "plan_name": "", "subscription_inactive": "true",
    }));
    assert_eq!(malformed.funding, Some(AccountFunding::Subscription));
    assert!(malformed.overflow_to_credits.is_none());
    assert!(malformed.used_percent.is_none() && malformed.resets_at.is_none());
    assert!(malformed.plan_name.is_none() && malformed.subscription_inactive.is_none());

    // A Balance key carries no plan details even if a server sends them.
    let credits = parse(json!({
        "funding": "credits", "used_percent": 10, "plan_name": "Pro", "subscription_inactive": true,
    }));
    assert_eq!(credits.funding, Some(AccountFunding::Credits));
    assert!(credits.used_percent.is_none() && credits.plan_name.is_none());
    assert!(credits.subscription_inactive.is_none());
}

#[test]
fn phala_errors_say_what_to_do_in_phala_cloud() {
    let reason = |status, data: Value| match phala_error(status, &data) {
        Error::Account(reason) => reason,
        other => panic!("{other:?}"),
    };
    // Phala Cloud's device sign-in refusals. `temporarily_unavailable` is retried instead.
    for (code, expected) in [
        ("access_denied", Reason::PhalaDeclined),
        ("expired_token", Reason::Expired),
        (
            "private_ai_plans_unavailable",
            Reason::PhalaPlanKeysUnavailable,
        ),
        ("subscription_key_limit_reached", Reason::PhalaPlanKeyLimit),
        ("subscription_not_active", Reason::PhalaPlanUnpaid),
        ("subscription_state_unavailable", Reason::PhalaPlanUnknown),
        ("no_active_subscription", Reason::PhalaNoPlan),
        ("private_ai_disabled", Reason::PhalaPrivateAiOff),
        ("subscription_owner_required", Reason::PhalaPlanNotOwner),
    ] {
        let data = json!({"detail": {"error": code, "error_description": "server text"}});
        assert_eq!(reason(StatusCode::BAD_REQUEST, data), expected, "{code}");
    }
    assert_eq!(
        reason(StatusCode::UNAUTHORIZED, json!({})),
        Reason::PhalaKeyRefused
    );
    // Only `private_ai_disabled` says so; another 403 has another cause.
    let rejected = |status, code| Reason::PhalaRejected { status, code };
    assert_eq!(
        reason(StatusCode::FORBIDDEN, json!({})),
        rejected(403, None)
    );
    for code in [
        json!({"error_code": "ERR-05-002"}),
        json!({"detail": {"error_code": "ERR-05-002"}}),
    ] {
        assert_eq!(
            reason(StatusCode::BAD_REQUEST, code),
            Reason::PhalaSignInLimit
        );
    }
    assert_eq!(
        reason(
            StatusCode::BAD_REQUEST,
            json!({"error_code": "ERR-05-001", "message": "internal text not shown"})
        ),
        rejected(400, Some((5, 1)))
    );
    for code in ["ERR-05-0011", "secret", "ERR-AB-001", "ERR-+5-001"] {
        assert_eq!(
            reason(StatusCode::BAD_GATEWAY, json!({"error_code": code})),
            rejected(502, None)
        );
    }
}

/// The name can change, so the ID is the account where Phala tells it.
#[tokio::test]
async fn phala_accounts_go_by_their_id() {
    let account = json!({"user": {"id": "usr_1", "username": "alice"}});
    let (base, _, _server) = phala_mock(&[], phala_self(account)).await;
    let credential = signed_in(client().unwrap(), 0, &base).await.unwrap();
    assert!(matches!(
        credential.auth,
        ProfileAuth::OAuth { ref account_id, account_name: Some(ref name), .. }
            if account_id == "usr_1" && name == "alice"
    ));
}

#[tokio::test]
async fn phala_retries_the_same_device_code_more_slowly_when_asked() {
    // The mock checks that every poll sends the same device code.
    let (base, calls, _server) = phala_mock(
        &["slow_down", "temporarily_unavailable", "access_denied"],
        phala_self(json!({})),
    )
    .await;
    let making = counting();
    let error = approved_key(
        &Client::new(),
        "test-app",
        "test-device".into(),
        0,
        valid(),
        &making,
        &base,
    )
    .await
    .err()
    .unwrap();
    assert_eq!(error, crate::Error::Account(Reason::PhalaDeclined));
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 3);
    // RFC 8628 §3.5: 5 seconds, then 10.
    assert_eq!(making.paused.lock().unwrap().as_secs(), 5 + 10);
}

#[tokio::test]
async fn phala_signs_in_after_cloud_could_not_confirm_the_key() {
    let (base, calls, _server) =
        phala_mock(&["temporarily_unavailable"], phala_self(json!({}))).await;
    let credential = signed_in(Client::new(), 0, &base).await.unwrap();
    assert_eq!(credential.key, "sk-test-credential");
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 2);
}

#[tokio::test]
async fn phala_backoff_stops_when_the_sign_in_expires_or_is_cancelled() {
    use std::sync::atomic::Ordering;
    const UNCONFIRMED: &[&str] = &["temporarily_unavailable"; 8];
    for cancelled in [false, true] {
        let (base, calls, _server) = phala_mock(UNCONFIRMED, phala_self(json!({}))).await;
        let left = Duration::from_secs(if cancelled { 60 } else { 2 });
        let mut pending = phala_login(base, SystemTime::now() + left);
        while calls.load(Ordering::SeqCst) == 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        // Phala may have left a key behind, so giving up asks once more, and then it is not known.
        if cancelled {
            tokio::time::sleep(Duration::from_millis(200)).await;
            let unused = timeout(Duration::from_secs(1), pending.unused_key());
            let lost = crate::Error::Account(Reason::AnswerLost);
            assert_eq!(unused.await.unwrap(), Err(lost));
        } else {
            let error = loop {
                match pending.poll("login").await {
                    Ok(_) => tokio::time::sleep(Duration::from_millis(20)).await,
                    Err(error) => break error,
                }
            };
            assert_eq!(error, crate::Error::Account(Reason::Expired));
        }
        // The second poll would have come after 5 seconds.
        assert_eq!(calls.load(Ordering::SeqCst), if cancelled { 2 } else { 1 });
    }
}

/// After a lost answer only a clear word of Phala says that there is no key.
#[tokio::test]
async fn a_last_look_that_does_not_settle_it_is_told() {
    let last_look = |base: String| async move {
        let making = Making {
            again: true,
            ..Making::default()
        };
        making.stop.cancel();
        let (client, device) = (Client::new(), "test-device".into());
        let look = approved_key(&client, "test-app", device, 1, valid(), &making, &base);
        look.await == Err(crate::Error::Account(Reason::AnswerLost))
    };
    for (answer, is_lost) in [
        (&["503"], true),
        (&["429"], true),
        (&["broken"], true),
        (&["slow_down"], true),
        (&["temporarily_unavailable"], true),
        (&["authorization_pending"], false),
        (&["access_denied"], false),
    ] {
        let (base, _, _server) = phala_mock(answer, phala_self(json!({}))).await;
        assert_eq!(last_look(base).await, is_lost, "{answer:?}");
    }
    let silent = post(|| async { std::future::pending::<()>().await });
    let app = Router::new().route("/api/v1/auth/device/token", silent);
    let (base, _server) = serve_test_app(app).await;
    assert!(last_look(base).await);
}

/// The key is there, and the account does not come: giving up does not wait for it.
#[tokio::test]
async fn giving_up_does_not_wait_for_the_account_of_a_key_that_is_there() {
    let asked = Arc::new(tokio::sync::Notify::new());
    let seen = asked.clone();
    let account = get(move || async move {
        seen.notify_one();
        std::future::pending::<()>().await;
    });
    let (base, _, _server) = phala_server(&[], account).await;
    let pending = phala_login(base, valid());
    asked.notified().await;
    let unused = timeout(Duration::from_secs(2), pending.unused_key());
    let key = (ServiceProvider::Phala, "sk-test-credential".to_owned());
    assert_eq!(
        unused.await.expect("it waited for the account"),
        Ok(Some(key))
    );
}

#[tokio::test]
async fn phala_pauses_are_at_least_what_it_asks_for() {
    use axum::response::IntoResponse;
    use std::sync::atomic::{AtomicUsize, Ordering};
    let first = |body: Value, status: StatusCode, then: Value| {
        let asked = Arc::new(AtomicUsize::new(0));
        move || {
            let is_first = asked.fetch_add(1, Ordering::SeqCst) == 0;
            let (body, then) = (body.clone(), then.clone());
            async move {
                match is_first {
                    true => (status, [("retry-after", "45")], Json(body)).into_response(),
                    false => Json(then).into_response(),
                }
            }
        }
    };
    let unconfirmed = json!({"detail": {"error": "temporarily_unavailable"}});
    let key = json!({"access_token": "sk-test-credential"});
    for status in [StatusCode::BAD_REQUEST, StatusCode::SERVICE_UNAVAILABLE] {
        let app = Router::new()
            .route(
                "/api/v1/auth/device/token",
                post(first(unconfirmed.clone(), status, key.clone())),
            )
            .route(
                "/api/v1/private_ai/self",
                get(first(
                    json!({}),
                    StatusCode::TOO_MANY_REQUESTS,
                    phala_self(json!({})),
                )),
            );
        let (base, _server) = serve_test_app(app).await;
        let making = counting();
        let (client, device) = (Client::new(), "test-device".into());
        let key = approved_key(&client, "test-app", device, 5, valid(), &making, &base);
        let key = key.await.unwrap();
        // The usual 5 seconds, then what was asked for.
        assert_eq!(making.paused.lock().unwrap().as_secs(), 5 + 45);
        key_self(&client, &key, 5, &making, &base).await.unwrap();
        assert_eq!(making.paused.lock().unwrap().as_secs(), 5 + 45 + 45);
    }
}

/// Cloud may answer the token request long after the usual client timeout, and
/// returns the key only once.
#[tokio::test]
async fn phala_waits_for_a_key_that_cloud_is_slow_to_create() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::Notify;
    let mints = Arc::new(AtomicUsize::new(0));
    let (asked, created) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let (count, arrived, ready) = (mints.clone(), asked.clone(), created.clone());
    let app = Router::new()
        .route(
            "/api/v1/auth/device/token",
            post(move || async move {
                count.fetch_add(1, Ordering::SeqCst);
                arrived.notify_one();
                ready.notified().await;
                Json(json!({"access_token": "sk-test-credential"}))
            }),
        )
        .route(
            "/api/v1/private_ai/self",
            phala_self_route(phala_self(json!({}))),
        );
    let (base, _server) = serve_test_app(app).await;
    // The client `begin` uses, with its own shorter timeout.
    let login = tokio::spawn(async move { signed_in(client().unwrap(), 0, &base).await });
    asked.notified().await;
    jump(Duration::from_secs(80)).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    created.notify_one();
    let credential = timeout(Duration::from_secs(60), login)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(credential.key, "sk-test-credential");
    assert_eq!(mints.load(Ordering::SeqCst), 1);
}

/// A server that sends `response` as it is to every request and then hangs up.
async fn raw_server(
    response: String,
) -> (
    String,
    Arc<std::sync::atomic::AtomicUsize>,
    AbortOnDropHandle<()>,
) {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let requests = Arc::new(AtomicUsize::new(0));
    let counted = requests.clone();
    let server = AbortOnDropHandle::new(tokio::spawn(async move {
        loop {
            let (mut stream, _) = listener.accept().await.unwrap();
            counted.fetch_add(1, Ordering::SeqCst);
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                request.push(stream.read_u8().await.unwrap());
            }
            // The client may stop reading an oversized body.
            let _ = stream.write_all(response.as_bytes()).await;
            let _ = stream.shutdown().await;
        }
    }));
    (base, requests, server)
}

#[tokio::test]
async fn refusals_with_an_unreadable_body_keep_their_status_and_end() {
    let truncated = |status: &str| {
        format!(
            "HTTP/1.1 {status}\r\ncontent-length: 500\r\nconnection: close\r\n\r\n{{\"detail\":"
        )
    };
    let oversized = |status: &str| {
        format!(
            "HTTP/1.1 {status}\r\ncontent-length: 70000\r\nconnection: close\r\n\r\n{}",
            "x".repeat(70_000)
        )
    };
    let rejected = |status| Reason::PhalaRejected { status, code: None };
    for (response, reason) in [
        (truncated("401 Unauthorized"), Reason::PhalaKeyRefused),
        (oversized("401 Unauthorized"), Reason::PhalaKeyRefused),
        (truncated("403 Forbidden"), rejected(403)),
        (oversized("404 Not Found"), rejected(404)),
    ] {
        let (base, requests, _server) = raw_server(response).await;
        let making = Making::default();
        let client = Client::new();
        let account = key_self(&client, "sk-test-credential", 1, &making, &base);
        let error = timeout(Duration::from_secs(60), account).await;
        let error = error.expect("a refusal must not be retried").unwrap_err();
        assert_eq!(error, crate::Error::Account(reason));
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 1);

        // The wait for the approval ends, too.
        let error = timeout(Duration::from_secs(60), signed_in(Client::new(), 1, &base)).await;
        let error = error.expect("a refusal must not be retried").err();
        assert_eq!(error, Some(crate::Error::Account(reason)));
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 2);

        // Other account requests keep the status too.
        let error = request_json(Client::new().get(&base)).await.unwrap_err();
        let status = match reason {
            Reason::PhalaRejected { status, .. } => status,
            _ => 401,
        };
        assert_eq!(error, crate::Error::Account(Reason::Rejected { status }));
    }
}

#[tokio::test]
async fn phala_sign_in_survives_broken_connections() {
    let lookups = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (base, calls, _server) = phala_server(
        &["broken", "authorization_pending", "broken"],
        get({
            let lookups = lookups.clone();
            move || async move {
                if lookups.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                    return broken_answer();
                }
                axum::response::IntoResponse::into_response(Json(phala_self(json!({}))))
            }
        }),
    )
    .await;
    phala(
        client().unwrap(),
        "test-app",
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

#[tokio::test]
async fn phala_pauses_grow_while_connections_break() {
    let (base, _, _server) = phala_mock(
        &["broken", "broken", "broken", "broken", "access_denied"],
        phala_self(json!({})),
    )
    .await;
    let making = counting();
    let error = approved_key(
        &Client::new(),
        "test-app",
        "test-device".into(),
        5,
        valid(),
        &making,
        &base,
    )
    .await
    .err()
    .unwrap();
    assert_eq!(error, crate::Error::Account(Reason::PhalaDeclined));
    assert_eq!(
        making.paused.lock().unwrap().as_secs(),
        5 + 10 + 20 + 30 + 30
    );
}

#[tokio::test]
async fn phala_asks_again_only_after_temporary_server_errors() {
    let (base, _, _server) = phala_mock(
        &["503", "temporarily_unavailable", "500"],
        phala_self(json!({})),
    )
    .await;
    let making = counting();
    let error = approved_key(
        &Client::new(),
        "test-app",
        "test-device".into(),
        5,
        valid(),
        &making,
        &base,
    )
    .await
    .err()
    .unwrap();
    assert_eq!(
        error,
        crate::Error::Account(Reason::PhalaRejected {
            status: 500,
            code: None
        })
    );
    // `Retry-After`, then 5 seconds more than at first.
    assert_eq!(making.paused.lock().unwrap().as_secs(), 5 + 45 + 10);
}

#[tokio::test]
async fn phala_names_a_key_whose_answer_was_lost() {
    let lost = Reason::AnswerLost;
    for (answers, expires, reason) in [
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
            Reason::Expired,
        ),
    ] {
        let (base, _, _server) = phala_mock(answers, phala_self(json!({}))).await;
        let error = approved_key(
            &client().unwrap(),
            "test-app",
            "test-device".into(),
            0,
            expires,
            &Making::default(),
            &base,
        )
        .await
        .err()
        .unwrap();
        assert_eq!(error, crate::Error::Account(reason));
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
        "test-app",
        "test-device".into(),
        0,
        expires,
        &Making::default(),
        &base,
    )
    .await
    .err()
    .unwrap();
    assert_eq!(error, crate::Error::Account(Reason::Unread));
}

#[tokio::test]
async fn phala_stops_asking_at_expiry_and_on_cancel() {
    let (base, calls, _server) = phala_mock(&["broken"; 100], phala_self(json!({}))).await;
    let error = phala(
        client().unwrap(),
        "test-app",
        "test-device".into(),
        1,
        SystemTime::now() + Duration::from_secs(2),
        &Making::default(),
        &base,
    )
    .await
    .err()
    .unwrap();
    assert_eq!(error, crate::Error::Account(Reason::Expired));
    let asked = calls.load(std::sync::atomic::Ordering::SeqCst);

    let worker = tokio::spawn(async move {
        phala(
            client()?,
            "test-app",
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
    for (rejection, reason) in [
        ("access_denied", Reason::Declined),
        ("invalid_grant", Reason::Rejected { status: 400 }),
    ] {
        let (base, _server) = device_server(Some(rejection)).await;
        let client = client().unwrap();
        let oauth = device_client(&base);
        let device = device_authorization(&client, &oauth).await.unwrap();
        let error = redpill(&client, &oauth, &device, &base, &base)
            .await
            .err()
            .unwrap();
        assert_eq!(error, crate::Error::Account(reason));
    }
}

#[test]
fn account_errors_say_what_went_wrong_without_the_raw_answer() {
    let cases = [
        ("org_required", Reason::OrganizationRequired),
        ("keys_permission_required", Reason::KeysPermissionRequired),
        (
            "organization_permission_required",
            Reason::KeysPermissionRequired,
        ),
        ("rate_limited", Reason::BalanceLimited),
        ("balance_unavailable", Reason::BalanceUnavailable),
        ("billing_permission_required", Reason::BalanceForbidden),
        ("account_mapping_conflict", Reason::Conflict),
        ("account_setup_unavailable", Reason::SetupUnavailable),
        ("account_service_unavailable", Reason::SetupUnavailable),
        ("organization_unavailable", Reason::SetupUnavailable),
        ("authorization_unavailable", Reason::SetupUnavailable),
        ("device_disabled", Reason::DeviceDisabled),
        (
            "subscription_personal_org_only",
            Reason::SubscriptionPersonalOnly,
        ),
        ("device_migration_required", Reason::DeviceCredentialBroken),
        ("device_credential_mismatch", Reason::DeviceCredentialBroken),
        ("invalid_authorization", Reason::AuthorizationInvalid),
        ("invalid_identity", Reason::AuthorizationInvalid),
        ("credentials_required", Reason::AuthorizationInvalid),
        ("device_unavailable", Reason::AuthorizationInvalid),
        (
            "key_store_unavailable",
            Reason::CredentialServiceUnavailable,
        ),
        ("account_unavailable", Reason::Unavailable),
        ("not_available", Reason::SignInUnavailable),
        ("access_denied", Reason::Declined),
        ("expired_token", Reason::Expired),
        ("unknown_code", Reason::Rejected { status: 400 }),
    ];
    for (code, reason) in cases {
        for data in [
            json!({ "error": code }),
            json!({ "detail": { "error": code, "internal": "secret-do-not-show" } }),
        ] {
            let error = account_error(StatusCode::BAD_REQUEST, &data);
            assert_eq!(error, crate::Error::Account(reason), "{data}");
        }
    }
    assert_eq!(
        account_error(StatusCode::BAD_GATEWAY, &json!({})),
        crate::Error::Account(Reason::Rejected { status: 502 })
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
            "/gone",
            axum::routing::delete(|| async {
                (
                    StatusCode::UNAUTHORIZED,
                    Json(json!({"detail":{"error":"device_unavailable"}})),
                )
            }),
        )
        .route(
            "/denied",
            axum::routing::delete(|| async { StatusCode::UNAUTHORIZED }),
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
    assert!(redpill("denied").await.is_err());
    assert!(redpill("gone").await.is_ok());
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
    assert_eq!(pending.unused_key().await, Ok(key()));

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
    assert_eq!(cancelled.await.unwrap(), Ok(key()));

    // An answer was lost, and Phala asked for a long pause. The cancel does not wait for that,
    // and asks once more what became of the key.
    let lost = || Err(crate::Error::Account(Reason::AnswerLost));
    for (answers, outcome) in [
        (&["503"][..], Ok(key())),
        (&["503", "expired_token"], lost()),
        (&["503", "authorization_pending"], Ok(None)),
        (&["503", "503"], lost()),
    ] {
        let (base, calls, _server) = phala_mock(answers, phala_self(json!({}))).await;
        let pending = phala_login(base, valid());
        while calls.load(std::sync::atomic::Ordering::SeqCst) == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let cancelled = timeout(Duration::from_secs(5), pending.unused_key()).await;
        assert_eq!(cancelled.unwrap(), outcome, "{answers:?}");
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    // Nobody agreed, and it is not asked again.
    let (base, calls, _server) =
        phala_mock(&["authorization_pending"; 64], phala_self(json!({}))).await;
    let pending = phala_login(base, valid());
    assert_eq!(pending.unused_key().await, Ok(None));
    let asked = calls.load(std::sync::atomic::Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), asked);
}
