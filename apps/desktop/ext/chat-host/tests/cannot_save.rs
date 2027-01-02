//! A device that is full after the swap, and a payer that goes during a renewal.
use std::{
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst},
        Arc, LazyLock,
    },
    time::Duration,
};

use account_login::test_support::{PHALA, REDPILL_KEY};
use axum::{extract::Form, http::StatusCode, routing::post, Json, Router};
use chat_host::{account, Credential, SealedValues};
use keyring_core::{mock, CredentialStore};
use serde_json::{json, Value};
use tokio::{
    net::TcpListener,
    sync::Semaphore,
    time::{sleep, timeout},
};

static STORE: LazyLock<Arc<CredentialStore>> = LazyLock::new(|| mock::Store::new().unwrap());
static FOLDER: LazyLock<tempfile::TempDir> = LazyLock::new(|| tempfile::tempdir().unwrap());
static ISSUED: AtomicUsize = AtomicUsize::new(0);
static HUNG: AtomicUsize = AtomicUsize::new(0);
static AWAY: AtomicBool = AtomicBool::new(false);
static ASKED: Semaphore = Semaphore::const_new(0);
/// A renewal is answered for each permit.
static ANSWER: Semaphore = Semaphore::const_new(0);

type Fields = std::collections::HashMap<String, String>;

async fn cloud(Form(fields): Form<Fields>) -> (StatusCode, Json<Value>) {
    if let Some(refresh) = fields.get("refresh_token") {
        if FOLDER.path().join("chats").is_file() {
            assert_eq!(refresh, "r1", "only the stored one is used");
        }
        ASKED.add_permits(1);
        ANSWER.acquire().await.unwrap().forget();
        if AWAY.load(SeqCst) {
            return (StatusCode::SERVICE_UNAVAILABLE, Json(json!({})));
        }
    }
    // After two seconds it is under 31 minutes, and good for half an hour.
    let n = ISSUED.fetch_add(1, SeqCst);
    let pair = json!({"access_token":format!("a{n}"), "refresh_token":format!("r{n}"), "expires_in":1861, "token_type":"bearer"});
    (StatusCode::OK, Json(pair))
}

async fn access(payer: &str) -> Result<String, String> {
    let found = account::payer_access(payer.into()).await?;
    found
        .map(|(key, _)| key.token.to_string())
        .ok_or("none".into())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_full_device_goes_on_and_a_payer_that_went_does_not() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    chat_host::keep_values_with(|| {
        Ok(SealedValues::new(FOLDER.path().join("chats"), || {
            Some(STORE.clone())
        }))
    });
    let keep = |issuer: &str, payer: &str| {
        let token = format!("legacy-{payer}").into();
        let issuer = issuer.to_owned();
        let key = Credential { issuer, token };
        chat_host::keep_sign_in("one".into(), None, payer.into(), key).unwrap();
    };

    // An issuer that hangs at the exchange is asked again after one second, then after two.
    let hanging = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", hanging.local_addr().unwrap());
    REDPILL_KEY.set(format!("{base}/key")).unwrap();
    tokio::spawn(async move {
        while let Ok((connection, _)) = hanging.accept().await {
            HUNG.fetch_add(1, SeqCst);
            drop(connection);
        }
    });
    keep("redpill", "plan");
    for asked in [1, 2, 2, 3] {
        assert_eq!(access("plan").await.unwrap(), "legacy-plan");
        assert_eq!(HUNG.load(SeqCst), asked);
        sleep(Duration::from_millis(1100)).await;
    }

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    PHALA.set(base).unwrap();
    let routes = Router::new().route("/oauth/token", post(cloud));
    tokio::spawn(async move { axum::serve(listener, routes).await.unwrap() });
    keep("phala", "balance");
    keep("phala", "plan");
    ANSWER.add_permits(5);
    assert_eq!(access("plan").await.unwrap(), "a1");
    assert_eq!(access("balance").await.unwrap(), "a3");
    sleep(Duration::from_secs(2)).await;

    let (chats, aside) = (FOLDER.path().join("chats"), FOLDER.path().join("aside"));
    std::fs::rename(&chats, &aside).unwrap();
    std::fs::write(&chats, "").unwrap();
    assert_eq!(access("plan").await.unwrap(), "a4");
    assert_eq!(access("plan").await.unwrap(), "a5");
    AWAY.store(true, SeqCst);
    assert_eq!(access("plan").await.unwrap(), "a1");
    AWAY.store(false, SeqCst);
    std::fs::remove_file(&chats).unwrap();
    std::fs::rename(&aside, &chats).unwrap();

    for signing_out in [false, true] {
        let payer = if signing_out { "plan" } else { "balance" };
        ASKED.forget_permits(usize::MAX);
        let renewing = tokio::spawn(access(payer));
        ASKED.acquire().await.unwrap().forget();
        let leaving = tokio::spawn(async move {
            if signing_out {
                account::sign_out(|_| async { true }).await.map(drop)
            } else {
                account::remove_payer("balance".into()).await
            }
        });
        timeout(Duration::from_secs(2), async {
            while account::payers().await.unwrap().contains(&payer.into()) {
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("leaving waits for the renewal");
        ANSWER.add_permits(1);
        assert!(renewing.await.unwrap().is_err());
        leaving.await.unwrap().unwrap();
    }
    assert!(account::payers().await.unwrap().is_empty());
}
