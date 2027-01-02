use account_login::test_support::PHALA;
use axum::{routing::post, Json, Router};
use chat_host::{account, Credential, SealedValues};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    LazyLock,
};

#[tokio::test]
async fn a_device_without_a_store_keeps_using_its_in_memory_key() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    static DIR: LazyLock<tempfile::TempDir> = LazyLock::new(|| tempfile::tempdir().unwrap());
    static EXCHANGES: AtomicUsize = AtomicUsize::new(0);
    chat_host::keep_values_with(|| Ok(SealedValues::new(DIR.path().join("chats"), || None)));
    let key = Credential {
        issuer: "phala".into(),
        token: "legacy".to_owned().into(),
    };
    chat_host::keep_sign_in("phala-u".into(), None, "plan".into(), key).unwrap();
    let routes = Router::new().route("/api/v1/auth/device/code", post(|Json(body): Json<Value>| async move {
        assert_eq!(body["scope"], "redpill:api-key");
        Json(json!({"device_code":"test","user_code":"ABCD","interval":1,"expires_in":600,
            "verification_uri":format!("{}/approve",PHALA.get().unwrap())}))
    })).route("/oauth/token", post(|| async {
        EXCHANGES.fetch_add(1, Ordering::SeqCst);
        Json(json!({"access_token":"a","refresh_token":"r","expires_in":3600,"token_type":"bearer"}))
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    PHALA
        .set(format!("http://{}", listener.local_addr().unwrap()))
        .unwrap();
    tokio::spawn(async move { axum::serve(listener, routes).await.unwrap() });
    let (key, _) = account::payer_access("plan".into()).await.unwrap().unwrap();
    assert_eq!(key.token.as_str(), "legacy");
    assert_eq!(EXCHANGES.load(Ordering::SeqCst), 0);
    let profile = serde_json::from_value(
        json!({"id":"chat","provider":"phala","name":"Phala","remoteUrl":"https://example.org"}),
    )
    .unwrap();
    let login = account_login::begin_chat(profile, account::can_store().await)
        .await
        .unwrap();
    assert_eq!(login.unused_chat_key().await.unwrap(), None);
}
