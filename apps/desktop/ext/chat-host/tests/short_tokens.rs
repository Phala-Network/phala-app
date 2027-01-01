//! A separate process owns the desktop's real sealed files and two loopback issuers.
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst},
        Arc, LazyLock,
    },
    time::Duration,
};

use account_login::{
    short::APP,
    test_support::{PHALA, REDPILL_KEY},
};
use axum::{
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{delete, get, post},
    Form, Json, Router,
};
use chat_host::{account, Credential, Opened, SealedValues};
use keyring_core::{mock, CredentialStore};
use serde_json::{json, Value};

static STORE: LazyLock<Arc<CredentialStore>> = LazyLock::new(|| mock::Store::new().unwrap());
static FOLDER: LazyLock<tempfile::TempDir> = LazyLock::new(|| tempfile::tempdir().unwrap());
static ISSUING: AtomicBool = AtomicBool::new(true);
static OFFLINE: AtomicBool = AtomicBool::new(false);
static SWAPS: AtomicUsize = AtomicUsize::new(0);
static ACTIVATIONS: AtomicUsize = AtomicUsize::new(0);
static RENEWALS: AtomicUsize = AtomicUsize::new(0);

fn values() -> Result<SealedValues, String> {
    Ok(SealedValues::new(FOLDER.path().join("chats"), || {
        Some(STORE.clone())
    }))
}

fn saved() -> Value {
    let Opened::Ready { items, .. } = values().unwrap().open("chat sign-in").unwrap() else {
        panic!()
    };
    serde_json::from_str(&items[0].1).unwrap()
}

fn pair(n: usize) -> Json<Value> {
    Json(
        json!({"access_token":format!("access-{n}"), "refresh_token":format!("refresh-{n}"), "expires_in":3600, "token_type":"bearer"}),
    )
}

type Fields = HashMap<String, String>;
async fn cloud(Form(fields): Form<Fields>) -> (StatusCode, Json<Value>) {
    assert_eq!(fields["client_id"], APP);
    if fields["grant_type"] == "refresh_token" {
        assert_eq!(fields["refresh_token"], "refresh-1");
        assert_eq!(saved()["held"][0]["session"]["old"], "legacy");
        if RENEWALS.fetch_add(1, SeqCst) == 0 {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({"error":"temporarily_unavailable"})),
            );
        }
        return (StatusCode::OK, pair(2));
    }
    assert_eq!(
        fields["grant_type"],
        "urn:ietf:params:oauth:grant-type:token-exchange"
    );
    assert_eq!(
        fields["subject_token_type"],
        "urn:ietf:params:oauth:token-type:access_token"
    );
    assert_eq!(fields["subject_token"], "legacy");
    assert_eq!(SWAPS.fetch_add(1, SeqCst), 0);
    (StatusCode::OK, pair(1))
}

fn status(ok: StatusCode) -> StatusCode {
    if OFFLINE.load(SeqCst) {
        StatusCode::SERVICE_UNAVAILABLE
    } else {
        ok
    }
}

async fn app() -> String {
    let routes = Router::new()
        .route("/oauth/token", post(cloud))
        .route("/oauth/revoke", post(|Form(form): Form<Fields>| async move {
            if form["token"].starts_with("access-") {
                return StatusCode::BAD_REQUEST;
            }
            assert!(matches!(form["token"].as_str(), "refresh-2" | "refresh-8"));
            status(StatusCode::OK)
        }))
        .route("/key/exchange", post(|headers: HeaderMap| async move {
            assert_eq!(headers["authorization"], "Bearer legacy");
            let turn = SWAPS.fetch_add(1, SeqCst);
            if turn == 0 { return (StatusCode::BAD_GATEWAY, Json(json!({}))); }
            (StatusCode::OK, pair(turn + 1))
        }))
        .route("/key/activate", post(|headers: HeaderMap| async move {
            let stale = ACTIVATIONS.fetch_add(1, SeqCst) == 0;
            let n = if stale { 2 } else { 3 };
            assert_eq!(headers["authorization"], format!("Bearer access-{n}"));
            let sealed = saved();
            let session = &sealed["held"][0]["session"];
            assert_eq!(session["pair"]["refresh"], format!("refresh-{n}"));
            assert_eq!(session["old"], "legacy");
            if stale {
                // The access token expired before activation was confirmed.
                return (StatusCode::UNAUTHORIZED, Json(json!({"detail":{"error":"device_unavailable"}}))).into_response();
            }
            StatusCode::NO_CONTENT.into_response()
        }))
        .route("/key/refresh", post(|Json(body): Json<Value>| async move {
            assert_eq!(body, json!({"refresh_token":"refresh-2"}));
            pair(3)
        }))
        .route("/key", delete(|headers: HeaderMap| async move {
            assert_eq!(headers["authorization"], "Bearer refresh-3");
            status(StatusCode::NO_CONTENT)
        }))
        .route("/api/v1/auth/device/code", post(|Json(body): Json<Value>| async move {
            assert_eq!(body["scope"],"redpill:api-key offline_access");
            assert_eq!(body["client_id"],APP);
            Json(json!({"device_code":"test","user_code":"ABCD","interval":1,"expires_in":600,
                "verification_uri":format!("{}/approve",PHALA.get().unwrap())}))
        }))
        .route("/api/v1/auth/device/token", post(|Json(body): Json<Value>| async move {
            assert_eq!(body["grant_type"], "urn:ietf:params:oauth:grant-type:device_code");
            assert_eq!(body["device_code"], "test");
            if ISSUING.load(SeqCst) { pair(8) } else { Json(json!({"access_token":"raw-key"})) }
        }))
        .route("/api/v1/private_ai/self", get(|headers: HeaderMap| async move {
            assert_eq!(headers["authorization"], if ISSUING.load(SeqCst) { "Bearer access-8" } else { "Bearer raw-key" });
            Json(json!({"user":{"id":"user","username":"Alex"},"workspace":{"name":"Team","slug":"team"}, "funding":"subscription", "used_percent":42}))
        }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, routes).await.unwrap() });
    base
}

async fn access() -> Result<String, String> {
    account::payer_access("plan".into())
        .await
        .map(|c| c.unwrap().0.token.to_string())
}

#[tokio::test]
async fn desktop_rotates_only_after_a_sealed_read_and_retries_sign_out() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    chat_host::keep_values_with(values);
    let base = app().await;
    PHALA.set(base.clone()).unwrap();
    REDPILL_KEY.set(format!("{base}/key")).unwrap();
    // Sign-out before any exchange must still check that the old key stopped working.
    let raw = Credential {
        issuer: "phala".into(),
        token: "legacy".to_owned().into(),
    };
    chat_host::keep_sign_in("phala-user".into(), None, "plan".into(), raw).unwrap();
    let left = account::sign_out(|key| async move {
        assert_eq!(key.token.as_str(), "legacy");
        false
    })
    .await
    .unwrap();
    assert_eq!(left.len(), 1);
    assert_eq!(chat_host::keys_to_end().len(), 1);
    account::end_keys(|key| async move { key.token.as_str() == "legacy" })
        .await
        .unwrap();
    assert!(chat_host::keys_to_end().is_empty());
    for issuer in ["redpill", "phala"] {
        SWAPS.store(0, SeqCst);
        let credential = Credential {
            issuer: issuer.into(),
            token: "legacy".to_owned().into(),
        };
        chat_host::keep_sign_in(format!("{issuer}-user"), None, "plan".into(), credential).unwrap();
        if issuer == "redpill" {
            assert_eq!(access().await.unwrap(), "legacy");
            assert_eq!(access().await.unwrap(), "legacy");
            assert_eq!(SWAPS.load(SeqCst), 1);
        } else {
            assert_eq!(access().await.unwrap(), "access-1");
            assert_eq!(saved()["held"][0]["session"]["old"], "legacy");
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
        let (a, b) = tokio::join!(access(), access());
        let n = if issuer == "redpill" { 3 } else { 2 };
        assert_eq!(a.unwrap(), format!("access-{n}"));
        assert_eq!(b.unwrap(), format!("access-{n}"));
        assert_eq!(ACTIVATIONS.load(SeqCst), 2);
        assert_eq!(SWAPS.load(SeqCst), if issuer == "redpill" { 2 } else { 1 });
        assert!(!saved().to_string().contains("legacy"));
        OFFLINE.store(true, SeqCst);
        let left = account::sign_out(|_| async { panic!("refresh sent to backend") })
            .await
            .unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(
            saved()["dropped"][0]["credential"]["token"],
            format!("refresh-{n}")
        );
        assert!(account::payers().await.unwrap().is_empty());
        OFFLINE.store(false, SeqCst);
        account::end_keys(|_| async { panic!("refresh sent to backend") })
            .await
            .unwrap();
        assert!(chat_host::keys_to_end().is_empty());
    }
    let profile = || {
        serde_json::from_value(
        json!({"id":"chat","provider":"phala","name":"Phala","remoteUrl":"https://example.org"}),
    )
    .unwrap()
    };
    let mut login = account_login::begin_chat(profile(), account::can_store().await)
        .await
        .unwrap();
    let id = login.presentation.id.clone();
    tokio::time::timeout(Duration::from_secs(10), async {
        while login.poll(&id).await.unwrap().is_none() {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    let (provider, access) = login.balance_credential(&id).await.unwrap();
    let balance = account_login::short::balance(&provider, &access)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(balance.used_percent, Some(42));
    assert!(balance.balance_usd.is_none() && balance.granted_usd.is_none());
    assert_eq!(
        login.unused_chat_key().await.unwrap(),
        Some(("refresh-8".into(), true))
    );
    ISSUING.store(false, SeqCst);
    let mut fallback = account_login::begin_chat(profile(), account::can_store().await)
        .await
        .unwrap();
    let id = fallback.presentation.id.clone();
    tokio::time::timeout(Duration::from_secs(10), async {
        while fallback.poll(&id).await.unwrap().is_none() {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    let (token, direct) = fallback.unused_chat_key().await.unwrap().unwrap();
    assert!(!direct);
    account::cancel_login(id, async {
        Ok::<_, String>(Some((
            Credential {
                issuer: "phala".into(),
                token: token.into(),
            },
            direct,
        )))
    })
    .await
    .unwrap();
    account::end_keys(|key| async move { key.token.as_str() == "raw-key" })
        .await
        .unwrap();
    assert!(chat_host::keys_to_end().is_empty());
}
