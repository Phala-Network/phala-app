//! The small secrets the chat keeps on this device, such as drafts. Each value
//! of an account is one file, sealed with a random key of that account that only
//! the system's credential store keeps. Without that store nothing is written:
//! the renderer then keeps the values in memory and says so.
//!
//! This follows Signal Desktop and Element Desktop, which keep a random
//! database key behind Electron's `safeStorage` (Keychain, DPAPI, Secret
//! Service), except that neither a missing store nor a weak one falls back to a
//! readable key.
//!
//! A file is `MAGIC`, `VERSION`, a random nonce and the XChaCha20-Poly1305
//! ciphertext of an [`Item`]. The header, the account and the file name are
//! authenticated with it, so a file changed, renamed or moved to another
//! account does not open. A file removed or replaced by its own older copy is
//! not noticed.

use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
};

use chacha20poly1305::{
    aead::{Aead, Generate, Payload},
    Key, KeyInit, XChaCha20Poly1305, XNonce,
};
use desktop_core::private_fs::{create_or_repair_private_dir, publish, Publish};
use keyring_core::{CredentialStore, Entry, Error as KeyringError};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const MAGIC: &[u8; 4] = b"PHCH";
const VERSION: u8 = 1;
const HEADER: usize = MAGIC.len() + 1;
const NONCE: usize = 24;
const EXTENSION: &str = "chat";
/// The credential's service name, beside the account it belongs to.
const SERVICE: &str = "org.dstack.private-ai-proxy.chat";

/// What a file holds.
#[derive(Serialize, Deserialize)]
struct Item<'a> {
    #[serde(borrow)]
    key: std::borrow::Cow<'a, str>,
    #[serde(borrow)]
    data: std::borrow::Cow<'a, str>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub(crate) enum Opened {
    Ready {
        items: Vec<(String, String)>,
        /// Files that do not open: damaged, sealed with another key, or
        /// written by a newer version. They stay as they are.
        unreadable: usize,
    },
    /// There is no credential store that keeps a key, so nothing may be saved.
    StoreUnavailable,
    /// The credential store does not give the key now, as when it is locked or
    /// the user refused. Trying again may help; a new key is never made.
    Locked,
    /// There are saved chats, but their key is gone from the credential store.
    KeyMissing,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum KeyError {
    Unavailable,
    Locked,
    Missing,
}

pub(crate) struct SealedValues {
    dir: PathBuf,
    store: Option<Arc<CredentialStore>>,
    /// The keys of the accounts opened so far. The lock also orders the writes.
    ciphers: Mutex<HashMap<String, XChaCha20Poly1305>>,
}

impl SealedValues {
    pub(crate) fn new(dir: PathBuf, store: Option<Arc<CredentialStore>>) -> Self {
        Self {
            dir,
            store,
            ciphers: Mutex::default(),
        }
    }

    /// Reads everything saved for an account, with a new key on its first use.
    pub(crate) fn open(&self, account: &str) -> io::Result<Opened> {
        let mut ciphers = self.lock();
        let dir = self.account_dir(account);
        let files = files(&dir)?;
        let cipher = match self.cipher(account, files.is_empty()) {
            Ok(cipher) => cipher,
            Err(KeyError::Unavailable) => return Ok(Opened::StoreUnavailable),
            Err(KeyError::Locked) => return Ok(Opened::Locked),
            Err(KeyError::Missing) => return Ok(Opened::KeyMissing),
        };
        let mut items = Vec::new();
        let mut unreadable = 0;
        for path in files {
            match unseal(&cipher, &dir, &path) {
                Some(item) => items.push(item),
                None => unreadable += 1,
            }
        }
        ciphers.insert(account.into(), cipher);
        Ok(Opened::Ready { items, unreadable })
    }

    /// Replaces an item in one step: a crash leaves the old one or the new one.
    pub(crate) fn set(&self, account: &str, key: &str, data: &str) -> io::Result<()> {
        let ciphers = self.lock();
        let cipher = ciphers.get(account).ok_or_else(not_open)?;
        let dir = self.account_dir(account);
        create_or_repair_private_dir(&self.dir)?;
        create_or_repair_private_dir(&dir)?;
        let path = dir.join(file_name(key));
        let sealed = seal(cipher, &dir, &path, key, data)?;
        publish(&path, Publish::Replace, |file| {
            io::Write::write_all(file, &sealed)
        })
    }

    pub(crate) fn remove(&self, account: &str, key: &str) -> io::Result<()> {
        let _order = self.lock();
        remove(&self.account_dir(account).join(file_name(key)))
    }

    /// Deletes everything saved for an account, what does not open included.
    /// The key goes first: whatever remains of the files stays unreadable.
    pub(crate) fn clear(&self, account: &str) -> io::Result<()> {
        let mut ciphers = self.lock();
        ciphers.remove(account);
        if let Some(entry) = self.entry(account) {
            match entry.delete_credential() {
                Ok(()) | Err(KeyringError::NoEntry) => {}
                Err(error) => tracing::warn!("Cannot delete the key of the sealed values: {error}"),
            }
        }
        for path in files(&self.account_dir(account))? {
            remove(&path)?;
        }
        Ok(())
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, XChaCha20Poly1305>> {
        self.ciphers.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Named by a hash, as an account id may hold any character.
    fn account_dir(&self, account: &str) -> PathBuf {
        self.dir.join(digest(account))
    }

    fn entry(&self, account: &str) -> Option<Entry> {
        self.store
            .as_ref()?
            .build(SERVICE, &digest(account), None)
            .ok()
    }

    fn cipher(&self, account: &str, first_use: bool) -> Result<XChaCha20Poly1305, KeyError> {
        let entry = self.entry(account).ok_or(KeyError::Unavailable)?;
        let unavailable = |error: KeyringError| {
            tracing::warn!("Cannot use the system's credential store: {error}");
            KeyError::Unavailable
        };
        // Kept as text: KDE Wallet holds no binary secrets.
        let secret = match entry.get_password() {
            Ok(secret) => secret,
            Err(KeyringError::NoEntry) if first_use => {
                let secret = hex::encode(Key::generate());
                entry.set_password(&secret).map_err(unavailable)?;
                // A store that does not keep the key would lose every chat.
                if entry.get_password().map_err(unavailable)? != secret {
                    return Err(KeyError::Unavailable);
                }
                secret
            }
            // Something is there, but it is no key of ours. It stays as it is.
            Err(
                KeyringError::NoEntry
                | KeyringError::BadEncoding(_)
                | KeyringError::BadDataFormat(..),
            ) => return Err(KeyError::Missing),
            // Not only `NoStorageAccess`: a locked macOS keychain is reported
            // as a failure of the platform.
            Err(error) => {
                tracing::warn!("Cannot read the key of the sealed values: {error}");
                return Err(KeyError::Locked);
            }
        };
        let mut key = Key::default();
        hex::decode_to_slice(secret, &mut key).map_err(|_| KeyError::Missing)?;
        Ok(XChaCha20Poly1305::new(&key))
    }
}

/// The store that keeps the keys. The App Store build has the entitlements of
/// a provisioning profile, which the data protection keychain needs; Apple
/// recommends it over the login keychain where it can be used.
pub(crate) fn credential_store() -> Option<Arc<CredentialStore>> {
    #[cfg(all(target_os = "macos", feature = "mac-app-store"))]
    let store = apple_native_keyring_store::protected::Store::new();
    #[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
    let store = apple_native_keyring_store::keychain::Store::new();
    #[cfg(windows)]
    let store = windows_native_keyring_store::Store::new();
    #[cfg(target_os = "linux")]
    let store = zbus_secret_service_keyring_store::Store::new();
    match store {
        Ok(store) => Some(store),
        Err(error) => {
            tracing::warn!("Cannot open the system's credential store: {error}");
            None
        }
    }
}

fn digest(text: &str) -> String {
    hex::encode(Sha256::digest(text))
}

fn file_name(key: &str) -> String {
    format!("{}.{EXTENSION}", digest(key))
}

fn not_open() -> io::Error {
    io::Error::other("the sealed values are not open")
}

/// The saved files, without the temporary ones an interrupted write left.
fn files(dir: &Path) -> io::Result<Vec<PathBuf>> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let mut files = Vec::new();
    for entry in entries {
        let path = entry?.path();
        match path.extension().and_then(|extension| extension.to_str()) {
            Some(EXTENSION) => files.push(path),
            Some("tmp") => remove(&path)?,
            _ => {}
        }
    }
    Ok(files)
}

fn remove(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

/// What a file is bound to: its format, its account and its own name.
fn associated(header: &[u8], dir: &Path, path: &Path) -> Vec<u8> {
    let name = |path: &Path| {
        path.file_name()
            .map(|name| name.as_encoded_bytes().to_vec())
            .unwrap_or_default()
    };
    [header, &name(dir), b"/", &name(path)].concat()
}

fn seal(
    cipher: &XChaCha20Poly1305,
    dir: &Path,
    path: &Path,
    key: &str,
    data: &str,
) -> io::Result<Vec<u8>> {
    let header = [MAGIC.as_slice(), &[VERSION]].concat();
    let nonce = XNonce::generate();
    let item = Item {
        key: key.into(),
        data: data.into(),
    };
    let sealed = cipher
        .encrypt(
            &nonce,
            Payload {
                msg: &serde_json::to_vec(&item)?,
                aad: &associated(&header, dir, path),
            },
        )
        .map_err(|_| io::Error::other("the chat could not be encrypted"))?;
    Ok([header.as_slice(), &nonce, &sealed].concat())
}

fn unseal(cipher: &XChaCha20Poly1305, dir: &Path, path: &Path) -> Option<(String, String)> {
    let file = fs::read(path).ok()?;
    let (header, rest) = file.split_at_checked(HEADER)?;
    if header != [MAGIC.as_slice(), &[VERSION]].concat() {
        return None;
    }
    let (nonce, sealed) = rest.split_at_checked(NONCE)?;
    let opened = cipher
        .decrypt(
            &XNonce::try_from(nonce).ok()?,
            Payload {
                msg: sealed,
                aad: &associated(header, dir, path),
            },
        )
        .ok()?;
    let item: Item = serde_json::from_slice(&opened).ok()?;
    Some((item.key.into_owned(), item.data.into_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use keyring_core::mock;

    fn store() -> Arc<CredentialStore> {
        mock::Store::new().unwrap()
    }

    fn values(dir: &Path, store: &Arc<CredentialStore>) -> SealedValues {
        SealedValues::new(dir.join("chats"), Some(store.clone()))
    }

    fn ready(items: &[(&str, &str)], unreadable: usize) -> Opened {
        Opened::Ready {
            items: items
                .iter()
                .map(|(key, data)| (key.to_string(), data.to_string()))
                .collect(),
            unreadable,
        }
    }

    fn only_file(values: &SealedValues, account: &str) -> PathBuf {
        let files = files(&values.account_dir(account)).unwrap();
        assert_eq!(files.len(), 1);
        files.into_iter().next().unwrap()
    }

    #[test]
    fn a_saved_chat_opens_after_a_restart_and_is_not_readable_on_disk() {
        let temp = tempfile::tempdir().unwrap();
        let store = store();
        let first = values(temp.path(), &store);
        assert_eq!(first.open("alice").unwrap(), ready(&[], 0));
        first
            .set("alice", "conversation/1", "a private title")
            .unwrap();
        first
            .set("alice", "conversation/1", "a private reply")
            .unwrap();

        let bytes = fs::read(only_file(&first, "alice")).unwrap();
        for clear in ["private", "conversation", "alice"] {
            assert!(!bytes.windows(clear.len()).any(|at| at == clear.as_bytes()));
        }
        assert_eq!(
            values(temp.path(), &store).open("alice").unwrap(),
            ready(&[("conversation/1", "a private reply")], 0)
        );
    }

    /// `src/nsh/chat/device-native.ts` reads this form.
    #[test]
    fn what_was_opened_keeps_its_form() {
        let form = |opened: &Opened| serde_json::to_string(opened).unwrap();
        assert_eq!(
            form(&ready(&[("one", "text")], 2)),
            r#"{"state":"ready","items":[["one","text"]],"unreadable":2}"#
        );
        assert_eq!(form(&Opened::Locked), r#"{"state":"locked"}"#);
    }

    #[test]
    fn a_changed_moved_or_newer_file_is_reported_and_kept() {
        let temp = tempfile::tempdir().unwrap();
        let values = values(temp.path(), &store());
        values.open("alice").unwrap();
        values.set("alice", "one", "text").unwrap();
        let path = only_file(&values, "alice");
        let good = fs::read(&path).unwrap();

        let mut last = good.clone();
        *last.last_mut().unwrap() ^= 1;
        let mut version = good.clone();
        version[MAGIC.len()] += 1;
        for bad in [last, version, good[..20].to_vec(), Vec::new()] {
            fs::write(&path, &bad).unwrap();
            assert_eq!(values.open("alice").unwrap(), ready(&[], 1));
            assert_eq!(fs::read(&path).unwrap(), bad);
        }

        fs::remove_file(&path).unwrap();
        fs::write(path.with_file_name(file_name("two")), &good).unwrap();
        assert_eq!(values.open("alice").unwrap(), ready(&[], 1));
    }

    #[test]
    fn accounts_have_their_own_keys_and_files() {
        let temp = tempfile::tempdir().unwrap();
        let values = values(temp.path(), &store());
        values.open("alice").unwrap();
        values.open("bob").unwrap();
        values.set("alice", "one", "from alice").unwrap();
        values.set("bob", "one", "from bob").unwrap();
        assert_eq!(
            values.open("alice").unwrap(),
            ready(&[("one", "from alice")], 0)
        );

        fs::copy(only_file(&values, "alice"), only_file(&values, "bob")).unwrap();
        assert_eq!(values.open("bob").unwrap(), ready(&[], 1));

        values.clear("bob").unwrap();
        assert_eq!(values.open("bob").unwrap(), ready(&[], 0));
        assert_eq!(
            values.open("alice").unwrap(),
            ready(&[("one", "from alice")], 0)
        );
    }

    #[test]
    fn an_interrupted_write_keeps_the_last_saved_chat() {
        let temp = tempfile::tempdir().unwrap();
        let store = store();
        let first = values(temp.path(), &store);
        first.open("alice").unwrap();
        first.set("alice", "one", "saved").unwrap();
        // What a crash between writing and renaming leaves behind.
        let path = only_file(&first, "alice");
        let partial = path.with_file_name(format!(".{}.x1y2.tmp", file_name("one")));
        fs::write(&partial, b"PHCH").unwrap();

        assert_eq!(
            values(temp.path(), &store).open("alice").unwrap(),
            ready(&[("one", "saved")], 0)
        );
        assert!(!partial.exists());
    }

    #[test]
    fn without_a_credential_store_nothing_is_written() {
        let temp = tempfile::tempdir().unwrap();
        let none = SealedValues::new(temp.path().join("chats"), None);
        assert_eq!(none.open("alice").unwrap(), Opened::StoreUnavailable);
        assert!(none.set("alice", "one", "text").is_err());

        assert!(!temp.path().join("chats").exists());
    }

    #[test]
    fn a_key_that_cannot_be_read_now_is_never_replaced() {
        let temp = tempfile::tempdir().unwrap();
        let keys = store();
        let refuse = |error| {
            let entry = keys.build(SERVICE, &digest("alice"), None).unwrap();
            let credential: &mock::Cred = entry.as_any().downcast_ref().unwrap();
            credential.set_error(error);
        };
        // Before the first chat is saved, when a new key would lose nothing yet.
        let first = values(temp.path(), &keys);
        assert_eq!(first.open("alice").unwrap(), ready(&[], 0));
        for error in [
            KeyringError::NoStorageAccess("locked".into()),
            KeyringError::PlatformFailure("interaction not allowed".into()),
        ] {
            refuse(error);
            let locked = values(temp.path(), &keys);
            assert_eq!(locked.open("alice").unwrap(), Opened::Locked);
            assert!(locked.set("alice", "one", "text").is_err());
        }
        // The key is still the one made first.
        first.set("alice", "one", "text").unwrap();
        assert_eq!(
            values(temp.path(), &keys).open("alice").unwrap(),
            ready(&[("one", "text")], 0)
        );
    }

    #[test]
    fn a_lost_or_wrong_key_never_replaces_saved_chats() {
        let temp = tempfile::tempdir().unwrap();
        let keys = store();
        let first = values(temp.path(), &keys);
        first.open("alice").unwrap();
        first.set("alice", "one", "text").unwrap();

        let lost = values(temp.path(), &store());
        assert_eq!(lost.open("alice").unwrap(), Opened::KeyMissing);
        assert!(lost.set("alice", "one", "new").is_err());

        let entry = first.entry("alice").unwrap();
        entry.set_password(&hex::encode(Key::generate())).unwrap();
        assert_eq!(first.open("alice").unwrap(), ready(&[], 1));

        // Deleting everything is the way out, with a new key.
        lost.clear("alice").unwrap();
        assert_eq!(lost.open("alice").unwrap(), ready(&[], 0));
        lost.set("alice", "one", "new").unwrap();
    }

    /// The system's own store, with a throwaway account that is gone after it:
    /// `cargo test --lib -- --ignored system_credential_store`. For CI and
    /// containers, not for a machine whose key store somebody uses.
    #[test]
    #[ignore = "uses the system's credential store"]
    fn the_system_credential_store_keeps_a_key() {
        struct Cleared<'a>(&'a SealedValues, &'a str);
        impl Drop for Cleared<'_> {
            fn drop(&mut self) {
                let _ = self.0.clear(self.1);
            }
        }
        let temp = tempfile::tempdir().unwrap();
        let account = format!("test-{}", std::process::id());
        let store = credential_store().expect("a credential store");
        let first = values(temp.path(), &store);
        let cleared = Cleared(&first, &account);
        assert_eq!(first.open(&account).unwrap(), ready(&[], 0));
        first.set(&account, "one", "text").unwrap();
        let again = values(temp.path(), &credential_store().unwrap());
        assert_eq!(again.open(&account).unwrap(), ready(&[("one", "text")], 0));
        drop(cleared);
        assert!(matches!(
            again.entry(&account).unwrap().get_password(),
            Err(KeyringError::NoEntry)
        ));
    }
}
