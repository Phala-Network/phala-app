use std::sync::{Arc, Mutex};

use chat_host::{
    account::{
        cancel_login, end_keys, finish_login, payers, sign_out, Finished, KeyLeft, Login, Made,
    },
    Credential,
};
use serde_json::json;

type Result<T> = std::result::Result<T, String>;

/// Ends keys at their provider, or finds it away.
#[derive(Clone, Default)]
struct Provider {
    ended: Arc<Mutex<Vec<String>>>,
    away: bool,
}

impl Provider {
    async fn end(self, credential: Credential) -> bool {
        if !self.away {
            self.ended
                .lock()
                .unwrap()
                .push(credential.token.to_string());
        }
        !self.away
    }

    async fn end_keys(&self) -> Vec<KeyLeft> {
        end_keys(|key| self.clone().end(key)).await.unwrap()
    }

    async fn sign_out(&self) -> Vec<KeyLeft> {
        let provider = self.clone();
        sign_out(move |key| provider.clone().end(key))
            .await
            .unwrap()
    }

    fn ended(&self) -> Vec<String> {
        std::mem::take(&mut *self.ended.lock().unwrap())
    }
}

fn credential(issuer: &str, key: &str) -> Credential {
    Credential {
        issuer: issuer.to_owned(),
        token: key.to_owned().into(),
    }
}

/// The sign-in `id` as the page tells it.
fn login(id: &str, account: &str, name: &str, payer: &str) -> Login {
    Login {
        id: id.to_owned(),
        account: account.to_owned(),
        name: Some(name.to_owned()),
        payer: payer.to_owned(),
    }
}

async fn made(issuer: &str, key: &str, user: &str, active: bool) -> Result<Made> {
    Ok(Made {
        pair: None,
        credential: credential(issuer, key),
        account_id: user.to_owned(),
        active,
    })
}

/// One for all, in a program of its own: the sign-in is the app's.
#[test]
fn a_sign_in_that_does_not_count_changes_nothing_and_its_key_ends() {
    let runtime = tokio::runtime::Runtime::new().unwrap();
    runtime.block_on(sign_ins());
}

async fn sign_ins() {
    let provider = Provider::default();
    let away = Provider {
        away: true,
        ..Provider::default()
    };
    let alex = |id, payer| login(id, "redpill-1", "Alex", payer);
    let first = || finish_login(alex("a", "1/credits"), made("redpill", "first", "1", true));
    assert_eq!(first().await, Ok(Finished::InUse));

    // Cancelled while the key was being made.
    let cancelled = async |key: &str, payer| {
        let making = async {
            cancel_login("b".to_owned(), async { Ok::<_, String>(None) }).await?;
            made("redpill", key, "1", true).await
        };
        finish_login(alex("b", payer), making).await
    };
    assert_eq!(
        cancelled("second", "2/credits").await,
        Ok(Finished::Cancelled)
    );
    assert_eq!(payers().await.unwrap(), ["1/credits"]);
    assert!(provider.end_keys().await.is_empty());
    assert_eq!(provider.ended(), ["second"]);
    // The provider gave the key again that is in use.
    assert_eq!(
        cancelled("first", "1/credits").await,
        Ok(Finished::Cancelled)
    );
    assert!(provider.end_keys().await.is_empty());
    assert!(provider.ended().is_empty());

    // The provider takes the new key no more.
    let ended = made("redpill", "spent", "1", false);
    assert_eq!(
        finish_login(alex("c", "2/credits"), ended).await,
        Ok(Finished::Ended)
    );
    assert!(provider.end_keys().await.is_empty());
    assert_eq!(provider.ended(), ["spent"]);

    // The page names another person than the one who signed in.
    let other = finish_login(alex("d", "1/credits"), made("redpill", "third", "2", true));
    assert!(other.await.is_err());
    let team = login("e", "phala-1", "Alex", "team/credits");
    assert!(finish_login(team, made("phala", "fourth", "2", true))
        .await
        .is_err());
    assert_eq!(payers().await.unwrap(), ["1/credits"]);
    let left = |provider: &str, account: &str| KeyLeft {
        provider: provider.to_owned(),
        account: Some(account.to_owned()),
    };
    let both = [left("redpill", "Alex"), left("phala", "Alex")];
    assert_eq!(away.end_keys().await, both);
    assert!(away.end_keys().await.is_empty());
    assert!(provider.end_keys().await.is_empty());
    assert_eq!(provider.ended(), ["third", "fourth"]);

    assert!(provider.sign_out().await.is_empty());
    assert_eq!(provider.ended(), ["first"]);
    // A sign-in was still open, and its key comes after the sign-out.
    let late = async { Ok::<_, String>(Some((credential("phala", "fifth"), false))) };
    cancel_login("f".to_owned(), late).await.unwrap();
    let nameless = json!(away.end_keys().await);
    assert_eq!(nameless, json!([{ "provider": "phala" }]));
    // Nobody is signed in who could sign out later, so it does not stay.
    assert!(provider.end_keys().await.is_empty());
    assert!(provider.ended().is_empty());
    assert!(payers().await.unwrap().is_empty());

    // One account after another at the same provider, and none of their keys can be ended.
    assert_eq!(first().await, Ok(Finished::InUse));
    let sam = login("g", "redpill-2", "Sam", "1/credits");
    let second = finish_login(sam, made("redpill", "sixth", "2", true));
    assert_eq!(second.await, Ok(Finished::InUse));
    assert_eq!(
        away.sign_out().await,
        [left("redpill", "Alex"), left("redpill", "Sam")]
    );
    assert!(provider.end_keys().await.is_empty());
    assert!(provider.ended().is_empty());

    assert_eq!(first().await, Ok(Finished::InUse));
    // The next sign-in was given up too, before the first one had its key.
    let making = async {
        for id in ["old", "newer"] {
            cancel_login(id.to_owned(), async { Ok::<_, String>(None) }).await?;
        }
        made("redpill", "slow", "1", true).await
    };
    let old = finish_login(alex("old", "2/credits"), making);
    assert_eq!(old.await, Ok(Finished::Cancelled));
    // The next one is done when the key of the one given up comes.
    let late = async {
        let next = finish_login(
            alex("next", "2/credits"),
            made("redpill", "next", "1", true),
        );
        assert_eq!(next.await, Ok(Finished::InUse));
        Ok::<_, String>(Some((credential("redpill", "late"), false)))
    };
    cancel_login("given up".to_owned(), late).await.unwrap();
    assert_eq!(payers().await.unwrap(), ["2/credits", "1/credits"]);
    assert!(provider.end_keys().await.is_empty());
    assert_eq!(provider.ended(), ["slow", "late"]);
}
