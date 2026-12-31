//! In a process of its own, as the sign-in is the app's.

use std::sync::{Arc, LazyLock};

use chat_host::{Credential, Opened, SealedValues, KEY_SERVICE};
use keyring_core::{mock, CredentialStore, Error};
use sha2::{Digest, Sha256};

const PLACE: &str = "chat sign-in";
static STORE: LazyLock<Arc<CredentialStore>> = LazyLock::new(|| mock::Store::new().unwrap());
static FOLDER: LazyLock<tempfile::TempDir> = LazyLock::new(|| tempfile::tempdir().unwrap());

fn values() -> Result<SealedValues, String> {
    Ok(SealedValues::new(FOLDER.path().join("chats"), || {
        Some(STORE.clone())
    }))
}

fn kept() -> usize {
    match values().unwrap().open(PLACE).unwrap() {
        Opened::Ready { items, .. } => items.len(),
        other => panic!("{other:?}"),
    }
}

#[test]
fn signing_out_while_the_key_store_is_locked_leaves_no_sign_in_on_the_disk() {
    chat_host::keep_values_with(values);
    let credential = Credential {
        issuer: "phala".to_owned(),
        token: "one".to_owned().into(),
    };
    let name = Some("Alex".to_owned());
    chat_host::keep_sign_in("a".to_owned(), name, "plan".to_owned(), credential).unwrap();
    assert_eq!(kept(), 1);

    let entry = STORE
        .build(KEY_SERVICE, &hex::encode(Sha256::digest(PLACE)), None)
        .unwrap();
    let locked: &mock::Cred = entry.as_any().downcast_ref().unwrap();
    locked.set_error(Error::NoStorageAccess("locked".into()));
    let left = chat_host::forget_sign_in().unwrap();
    // The app may end here. Until then the key can still be ended, and told by name.
    assert_eq!(kept(), 0);
    assert_eq!(left[0].name.as_deref(), Some("Alex"));
    assert!(!chat_host::holds_key(&left[0].credential).unwrap());
    assert_eq!(chat_host::keys_to_end().len(), 1);
    chat_host::forget_keys(&left).unwrap();
    assert!(chat_host::keys_to_end().is_empty());
}
