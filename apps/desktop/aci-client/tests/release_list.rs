mod list_host;

use std::time::SystemTime;

use aci_client::aci::release_list::ReleaseListError;
use aci_client::aci::verifier::GatewayRelease;
use list_host::{day, root, sha256, Edition, Host, CI, HOLDERS, RAPID, STABLE};
use sigstore_tuf::Error;

async fn listed(host: &Host) -> Result<Vec<String>, ReleaseListError> {
    let list = host.list.fetch().await?;
    let names = list.gateways.iter().map(|release| release.name().into());
    Ok(names.collect())
}

async fn refusal(host: &Host) -> Error {
    match listed(host).await {
        Err(ReleaseListError::List(error)) => error,
        other => panic!("{other:?}"),
    }
}

#[tokio::test]
async fn a_release_is_accepted_while_it_is_listed() {
    let host = Host::new().await;
    host.publish(Edition {
        entries: &[
            ("chat-1.json", b"for other programs"),
            ("gateway-rapid.json", RAPID),
            ("gateway-stable.json", STABLE),
        ],
        ..Edition::default()
    });
    let list = host.list.fetch().await.unwrap();
    let names: Vec<_> = list.gateways.iter().map(|release| release.name()).collect();
    let named = |file| GatewayRelease::parse(file).unwrap().name().to_owned();
    assert_eq!(names, [named(RAPID), named(STABLE)]);
    // The timestamp is the first to run out, then what the holders signed.
    let days = |at: SystemTime| at.duration_since(SystemTime::now()).unwrap().as_secs() / 86_400;
    assert_eq!((days(list.expires), days(list.signed_until)), (1, 89));

    host.publish(Edition {
        version: 2,
        entries: &[("gateway-stable.json", STABLE)],
        ..Edition::default()
    });
    assert_eq!(listed(&host).await.unwrap(), [named(STABLE)]);
}

#[tokio::test]
async fn an_expired_list_is_refused() {
    for role in ["timestamp", "snapshot", "targets"] {
        let host = Host::new().await;
        host.publish(Edition {
            expired: role,
            ..Edition::default()
        });
        let refusal = refusal(&host).await;
        assert!(
            matches!(&refusal, Error::Expired { role: of, .. } if of == role),
            "{role}: {refusal:?}"
        );
    }
    let mut host = Host::new().await;
    host.list.root = root(1, HOLDERS, &day(-1), &[1, 2]);
    host.publish(Edition::default());
    assert!(matches!(refusal(&host).await, Error::Expired { role, .. } if role == "root"));
}

#[tokio::test]
async fn an_older_list_than_the_last_one_is_refused() {
    let host = Host::new().await;
    host.publish(Edition {
        version: 2,
        ..Edition::default()
    });
    listed(&host).await.unwrap();
    host.publish(Edition::default());
    let refusal = refusal(&host).await;
    assert!(matches!(refusal, Error::Rollback { .. }), "{refusal:?}");
}

#[tokio::test]
async fn a_list_without_two_holders_is_refused() {
    let signers: [&[u8]; 5] = [&[], &[1], &[1, 1], &[1, CI], &[1, 4]];
    for by in signers {
        let host = Host::new().await;
        host.publish(Edition {
            by,
            ..Edition::default()
        });
        let refusal = refusal(&host).await;
        assert!(
            !matches!(refusal, Error::Transport { .. }),
            "{by:?}: {refusal:?}"
        );
    }
}

#[tokio::test]
async fn the_holders_change_only_with_the_consent_of_two_of_them() {
    let host = Host::new().await;
    let by_new_holders = || Edition {
        by: &[1, 4],
        ..Edition::default()
    };
    host.publish(by_new_holders());
    host.put(
        "metadata/2.root.json",
        &root(2, [1, 4, 5], &day(300), &[1, 4, 5]),
    );
    refusal(&host).await;

    host.put(
        "metadata/2.root.json",
        &root(2, [1, 2, 4], &day(300), &[1, 2]),
    );
    listed(&host).await.unwrap();
    // The third one is no longer a holder.
    host.publish(Edition {
        version: 2,
        by: &[1, 3],
        ..Edition::default()
    });
    refusal(&host).await;
}

#[tokio::test]
async fn an_entry_other_than_the_signed_one_is_refused() {
    let host = Host::new().await;
    host.publish(Edition::default());
    let path = format!("targets/{}.gateway-stable.json", sha256(STABLE));
    host.put(&path, RAPID);
    refusal(&host).await;
    host.files.lock().unwrap().remove(&format!("/{path}"));
    refusal(&host).await;
}

#[tokio::test]
async fn an_entry_that_is_not_understood_spoils_the_list() {
    let host = Host::new().await;
    host.publish(Edition {
        entries: &[("gateway-new.json", b"{}"), ("gateway-stable.json", STABLE)],
        ..Edition::default()
    });
    let refusal = listed(&host).await.unwrap_err();
    assert!(
        matches!(&refusal, ReleaseListError::Entry { name, .. } if name == "gateway-new.json"),
        "{refusal:?}"
    );
}

#[tokio::test]
async fn a_list_whose_state_is_lost_is_refused() {
    let mut host = Host::new().await;
    host.publish(Edition::default());
    // Cannot be read, though it could be replaced: a link to itself.
    #[cfg(unix)]
    {
        std::fs::create_dir_all(&host.list.state).unwrap();
        let file = host.list.state.join("timestamp.json");
        std::os::unix::fs::symlink("timestamp.json", file).unwrap();
        assert!(matches!(refusal(&host).await, Error::Io { .. }));
    }
    // Cannot be written, not even by root.
    if cfg!(target_os = "linux") {
        let state = std::mem::replace(&mut host.list.state, "/proc/release-list".into());
        let _ = std::fs::remove_dir_all(state);
        let refusal = listed(&host).await.unwrap_err();
        assert!(matches!(refusal, ReleaseListError::State(_)), "{refusal:?}");
    }
}
