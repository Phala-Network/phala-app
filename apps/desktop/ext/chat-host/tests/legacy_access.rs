use chat_host::{
    account::{self, end_keys},
    Credential,
};
use std::sync::Mutex;

#[tokio::test]
async fn without_short_tokens_nothing_waits_for_another_key_to_end() {
    use tokio::sync::oneshot;
    use tokio::time::{timeout, Duration};
    assert!(!account_login::short::enabled("phala") && !account_login::short::enabled("redpill"));
    let key = |name: &str| Credential {
        issuer: "phala".into(),
        token: name.to_owned().into(),
    };
    for (payer, token) in [("balance", "other"), ("plan", "current")] {
        chat_host::keep_sign_in("phala-u".into(), None, payer.into(), key(token)).unwrap();
    }
    let login = account::Login {
        id: "x".into(),
        account: "phala-u".into(),
        name: None,
        payer: "plan".into(),
    };
    account::finish_login::<String>(login, async {
        Ok(account::Made {
            pair: None,
            credential: key("old"),
            account_id: "u".into(),
            active: false,
        })
    })
    .await
    .unwrap();
    let (began, waiting) = oneshot::channel();
    let (release, finish) = oneshot::channel();
    let ending = tokio::spawn(async move {
        let began = Mutex::new(Some(began));
        let finish = Mutex::new(Some(finish));
        end_keys(|_| {
            let wait = finish.lock().unwrap().take().unwrap();
            began.lock().unwrap().take().unwrap().send(()).unwrap();
            async move {
                let _ = wait.await;
                true
            }
        })
        .await
    });
    waiting.await.unwrap();
    let read = timeout(
        Duration::from_secs(1),
        chat_host::account::payer_access("plan".into()),
    )
    .await;
    let removed = timeout(
        Duration::from_secs(1),
        account::remove_payer("balance".into()),
    )
    .await;
    release.send(()).unwrap();
    ending.await.unwrap().unwrap();
    assert_eq!(read.unwrap().unwrap().unwrap().0.token.as_str(), "current");
    removed.unwrap().unwrap();
    assert_eq!(account::payers().await.unwrap(), ["plan"]);
}
