mod list_host;

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::time::SystemTime;

use aci_client::aci::release_list::{EntryError, ReleaseListError};
use aci_client::aci::verifier::GatewayRelease;
use list_host::{day, root, sha256, Edition, Host, CI, HOLDERS, RAPID, STABLE};
use sigstore_tuf::Error;

async fn listed(host: &Host) -> Result<Vec<String>, ReleaseListError> {
    let list = host.list.fetch().await?;
    let names = list.gateways.iter().map(|release| release.name().into());
    Ok(names.collect())
}

/// A release of a service that requests are sealed to.
fn service() -> Vec<u8> {
    let mut file: serde_json::Value = serde_json::from_slice(STABLE).unwrap();
    file.as_object_mut().unwrap().remove("tls");
    file["schema"] = "sealed-service-measurements/v1".into();
    file["release"] = "chat-1".into();
    file.to_string().into_bytes()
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
            ("chat-1.json", &service()),
            ("later-1.json", b"for other programs"),
            ("gateway-rapid.json", RAPID),
            ("gateway-stable.json", STABLE),
        ],
        ..Edition::default()
    });
    let list = host.list.fetch().await.unwrap();
    let names: Vec<_> = list.gateways.iter().map(|release| release.name()).collect();
    let named = |file| GatewayRelease::parse(file).unwrap().name().to_owned();
    assert_eq!(names, [named(RAPID), named(STABLE)]);
    let services: Vec<_> = list.services.iter().map(GatewayRelease::name).collect();
    assert_eq!(services, ["chat-1"]);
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

type Files = BTreeMap<String, Vec<u8>>;

fn files(directory: &Path) -> Files {
    let mut files = Files::new();
    for part in ["", "root_history", "targets"] {
        let Ok(entries) = fs::read_dir(directory.join(part)) else {
            continue;
        };
        for path in entries.map(|entry| entry.unwrap().path()) {
            if path.is_file() {
                let name = path.strip_prefix(directory).unwrap().to_str().unwrap();
                files.insert(name.to_owned(), fs::read(&path).unwrap());
            }
        }
    }
    files
}

/// Every state in which the process could have been stopped, whatever the order of
/// its writes: those that kept only some of them.
fn stopped(before: &Files, after: &Files) -> Vec<Files> {
    let written: Vec<_> = after
        .iter()
        .filter(|(name, file)| before.get(*name) != Some(*file))
        .collect();
    let some = |choice: u32| {
        let mut files = before.clone();
        for (at, (name, file)) in written.iter().enumerate() {
            if choice & (1 << at) != 0 {
                files.insert((*name).clone(), (*file).clone());
            }
        }
        files
    };
    (0..1 << written.len()).map(some).collect()
}

fn restore(directory: &Path, state: &Files) {
    fs::remove_dir_all(directory).unwrap();
    for (name, file) in state {
        let path = directory.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, file).unwrap();
    }
}

#[tokio::test]
async fn a_stolen_ci_key_does_not_bring_a_withdrawn_release_back() {
    let host = Host::new().await;
    host.publish(Edition::default());
    listed(&host).await.unwrap();
    let before = files(&host.list.state);
    let withdrawn = || Edition {
        version: 2,
        entries: &[("gateway-stable.json", STABLE)],
        ..Edition::default()
    };
    host.publish(withdrawn());
    let current = listed(&host).await.unwrap();
    let after = files(&host.list.state);

    // Newer signatures of CI on the older list.
    let publish_old = || {
        host.publish(Edition {
            ahead: 5,
            ..Edition::default()
        })
    };
    publish_old();
    for _ in 0..3 {
        listed(&host).await.unwrap_err();
    }
    let attacked = files(&host.list.state);
    for state in stopped(&after, &attacked) {
        restore(&host.list.state, &state);
        publish_old();
        listed(&host).await.unwrap_err();
        if let Ok(list) = host.list.saved().await {
            assert_eq!(list.gateways.len(), 1);
        }
        // The holders sign again, and CI catches up.
        host.publish(Edition {
            ahead: 6,
            ..withdrawn()
        });
        assert_eq!(listed(&host).await.unwrap(), current);
    }

    host.publish(withdrawn());
    for state in stopped(&before, &after) {
        restore(&host.list.state, &state);
        assert_eq!(listed(&host).await.unwrap(), current);
    }
}

#[tokio::test]
async fn the_saved_list_holds_like_the_fetched_one() {
    let mut host = Host::new().await;
    host.list.saved().await.unwrap_err();
    host.publish(Edition::default());
    let fetched = host.list.fetch().await.unwrap();
    host.files.lock().unwrap().clear();
    let missed = host.list.fetch().await.unwrap_err();
    // It answered, and has no list: not to be taken for an outage.
    assert!(!missed.is_unreachable(), "{missed:?}");
    let url = std::mem::replace(&mut host.list.url, "https://localhost:1".into());
    let missed = host.list.fetch().await.unwrap_err();
    assert!(missed.is_unreachable(), "{missed:?}");
    host.list.url = url;
    let saved = host.list.saved().await.unwrap();
    assert_eq!(saved.expires, fetched.expires);
    assert_eq!(saved.gateways.len(), fetched.gateways.len());

    // Not when it has expired: here the root.
    let mut host = Host::new().await;
    host.publish(Edition::default());
    host.list.fetch().await.unwrap();
    host.list.root = root(1, HOLDERS, &day(-1), &[1, 2]);
    host.list.saved().await.unwrap_err();
}

#[tokio::test]
async fn a_host_that_hides_the_next_root_is_noticed() {
    let host = Host::new().await;
    host.publish(Edition::default());
    assert!(!host.list.fetch().await.unwrap().root_forbidden);
    host.forbid("metadata/2.root.json");
    assert!(host.list.fetch().await.unwrap().root_forbidden);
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
async fn an_entry_that_is_not_understood_or_of_another_kind_spoils_the_list() {
    for (entry, file, other_kind) in [
        ("gateway-new.json", &b"{}"[..], false),
        ("gateway-new.json", &service(), true),
        ("chat-new.json", STABLE, true),
    ] {
        let host = Host::new().await;
        host.publish(Edition {
            entries: &[(entry, file), ("gateway-stable.json", STABLE)],
            ..Edition::default()
        });
        match listed(&host).await.unwrap_err() {
            ReleaseListError::Entry { name, error } => {
                assert_eq!(name, entry);
                assert_eq!(matches!(error, EntryError::Kind), other_kind, "{error:?}");
            }
            refusal => panic!("{refusal:?}"),
        }
    }
}

#[tokio::test]
async fn a_list_whose_state_is_lost_is_refused() {
    let mut host = Host::new().await;
    host.publish(Edition::default());
    // Cannot be read, though it could be replaced: a link to itself.
    #[cfg(unix)]
    {
        fs::create_dir_all(&host.list.state).unwrap();
        let file = host.list.state.join("accepted-version");
        std::os::unix::fs::symlink("accepted-version", file).unwrap();
        let refusal = listed(&host).await.unwrap_err();
        assert!(
            matches!(refusal, ReleaseListError::State(..)),
            "{refusal:?}"
        );
    }
    // Cannot be written, not even by root.
    if cfg!(target_os = "linux") {
        let state = std::mem::replace(&mut host.list.state, "/proc/release-list".into());
        let _ = fs::remove_dir_all(state);
        let refusal = listed(&host).await.unwrap_err();
        assert!(
            matches!(refusal, ReleaseListError::State(..)),
            "{refusal:?}"
        );
    }
}
