//! Secrets in the phone's own key storage, through the same `keyring-core`
//! stores the desktop app uses.
//!
//! - iPhone: the data protection keychain, `AfterFirstUnlockThisDeviceOnly`, so
//!   a secret is in no backup and on no other device.
//! - Android: an AES-256-GCM key that never leaves the Android Keystore wraps
//!   each secret; the app keeps only the wrapped form, out of every backup
//!   (`allowBackup` in `nsh.json`).
//!
//! An app deleted and installed again starts without secrets on both.
//!
//! A secret is made only after the storage said that there is none. Every other
//! answer is reported, and nothing is ever kept in a readable form instead.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use chacha20poly1305::{aead::Generate, Key};
use keyring_core::{CredentialStore, Entry, Error};
use zeroize::Zeroizing;

/// The service name of every entry. It stays the same if the app's id changes.
const SERVICE: &str = "phala-chat";
/// The key that opens every chat of this phone.
pub const ACCOUNT_KEY: &str = "account-key";
/// The issuer and token of the sign-in, as JSON.
pub const CREDENTIAL: &str = "credential";
/// Everything the app keeps here, for `clear`.
const NAMES: [&str; 2] = [ACCOUNT_KEY, CREDENTIAL];

pub type Secret = Zeroizing<Vec<u8>>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum SecretError {
    /// There is one, but the phone does not give it now. Trying again later helps.
    #[error("The phone's key storage is locked.")]
    Locked,
    /// There was one, and it can never be read again.
    #[error("The key on this phone is lost.")]
    Lost,
    /// The phone's key storage does not work, so nothing may be saved.
    #[error("The phone's key storage cannot be used.")]
    Unavailable,
}

type OpenStore = fn() -> Result<Arc<CredentialStore>, Error>;

pub struct Secrets {
    open: OpenStore,
    /// Opened on first use, and again after a failure. The lock also makes
    /// "read, then create" one step.
    store: Mutex<Option<Arc<CredentialStore>>>,
}

impl Secrets {
    pub const fn new(open: OpenStore) -> Self {
        Self {
            open,
            store: Mutex::new(None),
        }
    }

    pub fn read(&self, name: &str) -> Result<Option<Secret>, SecretError> {
        let mut store = self.lock();
        let entry = self.entry(&mut store, name)?;
        self.read_entry(&store, &entry, name)
    }

    /// Makes a random 256-bit key. `false` when there is one already, which stays.
    pub fn create(&self, name: &str) -> Result<bool, SecretError> {
        let mut store = self.lock();
        let entry = self.entry(&mut store, name)?;
        if self.read_entry(&store, &entry, name)?.is_some() {
            return Ok(false);
        }
        write(&entry, &Key::generate())?;
        Ok(true)
    }

    pub fn write(&self, name: &str, secret: &[u8]) -> Result<(), SecretError> {
        write(&self.entry(&mut self.lock(), name)?, secret)
    }

    /// Forgets every secret, the damaged ones included.
    pub fn clear(&self) -> Result<(), SecretError> {
        let mut store = self.lock();
        for name in NAMES {
            remove(&self.entry(&mut store, name)?).map_err(|error| reason(&error))?;
        }
        Ok(())
    }

    /// Android's store answers "no entry" for a value it cannot decode, so there
    /// is none only if it does not list one either.
    fn read_entry(
        &self,
        store: &Option<Arc<CredentialStore>>,
        entry: &Entry,
        name: &str,
    ) -> Result<Option<Secret>, SecretError> {
        let secret = read(entry)?;
        if cfg!(target_os = "android") && secret.is_none() {
            let user = format!("^{name}$");
            let spec = std::collections::HashMap::from([("user", user.as_str())]);
            let listed = store
                .as_ref()
                .ok_or(SecretError::Unavailable)?
                .search(&spec)
                .map_err(|error| reason(&error))?;
            if !listed.is_empty() {
                return Err(SecretError::Lost);
            }
        }
        Ok(secret)
    }

    fn lock(&self) -> MutexGuard<'_, Option<Arc<CredentialStore>>> {
        self.store.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn entry(
        &self,
        store: &mut Option<Arc<CredentialStore>>,
        name: &str,
    ) -> Result<Entry, SecretError> {
        let store = match store {
            Some(store) => store,
            None => store.insert((self.open)().map_err(|error| reason(&error))?),
        };
        store
            .build(SERVICE, name, modifiers().as_ref())
            .map_err(|error| reason(&error))
    }
}

fn read(entry: &Entry) -> Result<Option<Secret>, SecretError> {
    // Android's store reports a Keystore that failed once as damaged data, so a
    // secret counts as lost only when a second read says so too.
    let secret = match entry.get_secret() {
        Err(error) if reason(&error) == SecretError::Lost => entry.get_secret(),
        secret => secret,
    };
    match secret {
        Ok(secret) => Ok(Some(Zeroizing::new(secret))),
        Err(Error::NoEntry) => Ok(None),
        Err(error) => Err(reason(&error)),
    }
}

fn write(entry: &Entry, secret: &[u8]) -> Result<(), SecretError> {
    entry.set_secret(secret).map_err(|error| reason(&error))?;
    // A storage that does not keep the key would lose every chat.
    match read(entry)? {
        Some(kept) if *kept == secret => Ok(()),
        _ => Err(SecretError::Unavailable),
    }
}

fn remove(entry: &Entry) -> Result<(), Error> {
    match entry.delete_credential() {
        Err(Error::NoEntry) => Ok(()),
        removed => removed,
    }
}

fn reason(error: &Error) -> SecretError {
    match error {
        Error::NoStorageAccess(_) => SecretError::Locked,
        // Android: the wrapped secrets are there, but their Keystore key is gone or another one.
        Error::BadStoreFormat(_) | Error::BadDataFormat(..) | Error::BadEncoding(_) => {
            SecretError::Lost
        }
        #[cfg(target_os = "ios")]
        Error::PlatformFailure(source) if ios::is_locked(source.as_ref()) => SecretError::Locked,
        _ => SecretError::Unavailable,
    }
}

#[cfg(target_os = "ios")]
mod ios {
    use std::{collections::HashMap, fs, path::PathBuf};

    use keyring_core::{api::CredentialStoreApi, Error};

    use super::{remove, NAMES, SERVICE};

    /// `errSecInteractionNotAllowed`: not unlocked since the phone started.
    const INTERACTION_NOT_ALLOWED: i32 = -25308;

    pub(super) fn is_locked(error: &(dyn std::error::Error + 'static)) -> bool {
        error
            .downcast_ref::<security_framework::base::Error>()
            .is_some_and(|error| error.code() == INTERACTION_NOT_ALLOWED)
    }

    /// The keychain outlives a deleted app, and the app's files do not. So
    /// without this file, whatever the keychain has is from an earlier install:
    /// the user deleted that app and expects its chats and sign-in to be gone.
    pub(super) fn forget_earlier_install(store: &dyn CredentialStoreApi) -> Result<(), Error> {
        let failed = |error: std::io::Error| Error::NoStorageAccess(Box::new(error));
        let home = std::env::var_os("HOME")
            .ok_or_else(|| Error::NotSupportedByStore("no home directory".into()))?;
        let folder = PathBuf::from(home).join("Library/Application Support");
        let installed = folder.join("phala-chat.installed");
        if !installed.try_exists().map_err(failed)? {
            for name in NAMES {
                remove(&store.build(SERVICE, name, Some(&modifiers()))?)?;
            }
            fs::create_dir_all(folder).map_err(failed)?;
            fs::write(installed, []).map_err(failed)?;
        }
        Ok(())
    }

    pub(super) fn modifiers() -> HashMap<&'static str, &'static str> {
        HashMap::from([("access-policy", "after-first-unlock-this-device-only")])
    }
}

fn modifiers() -> Option<std::collections::HashMap<&'static str, &'static str>> {
    #[cfg(target_os = "ios")]
    return Some(ios::modifiers());
    #[cfg(not(target_os = "ios"))]
    None
}

/// The phone's own storage. Elsewhere, as in headless tests, there is none.
pub fn phone_store() -> Result<Arc<CredentialStore>, Error> {
    #[cfg(target_os = "android")]
    {
        let config = std::collections::HashMap::from([("name", SERVICE)]);
        let store = android_native_keyring_store::Store::new_with_configuration(&config)?;
        Ok(store)
    }
    #[cfg(target_os = "ios")]
    {
        let store = apple_native_keyring_store::protected::Store::new()?;
        ios::forget_earlier_install(store.as_ref())?;
        Ok(store)
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    Err(Error::NotSupportedByStore("not a phone".into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use keyring_core::mock;

    fn mock_store() -> Result<Arc<CredentialStore>, Error> {
        Ok(mock::Store::new()?)
    }

    fn fail_next(secrets: &Secrets, name: &str, error: Error) {
        let entry = secrets.entry(&mut secrets.lock(), name).unwrap();
        let credential: &mock::Cred = entry.as_any().downcast_ref().unwrap();
        credential.set_error(error);
    }

    #[test]
    fn a_key_is_made_once_and_kept() {
        let secrets = Secrets::new(mock_store);
        assert_eq!(secrets.read("account"), Ok(None));
        assert_eq!(secrets.create("account"), Ok(true));
        let key = secrets.read("account").unwrap().unwrap();
        assert_eq!(key.len(), 32);
        assert_eq!(secrets.create("account"), Ok(false));
        assert_eq!(secrets.read("account").unwrap().unwrap(), key);
        assert_eq!(secrets.read("another"), Ok(None));
    }

    #[test]
    fn signing_out_forgets_every_secret() {
        let secrets = Secrets::new(mock_store);
        secrets.create(ACCOUNT_KEY).unwrap();
        secrets.write(CREDENTIAL, b"token").unwrap();
        secrets.clear().unwrap();
        secrets.clear().unwrap();
        assert_eq!(secrets.read(ACCOUNT_KEY), Ok(None));
        assert_eq!(secrets.read(CREDENTIAL), Ok(None));
    }

    #[test]
    fn a_key_that_cannot_be_read_is_reported_and_never_replaced() {
        let secrets = Secrets::new(mock_store);
        secrets.create("account").unwrap();
        let key = secrets.read("account").unwrap().unwrap();
        for (error, expected) in [
            (Error::NoStorageAccess("locked".into()), SecretError::Locked),
            (
                Error::PlatformFailure("broken".into()),
                SecretError::Unavailable,
            ),
        ] {
            fail_next(&secrets, "account", error);
            assert_eq!(secrets.create("account"), Err(expected));
        }
        // One failed decryption is not a lost key.
        fail_next(
            &secrets,
            "account",
            Error::BadDataFormat(Vec::new(), "tag".into()),
        );
        assert_eq!(secrets.read("account").unwrap().unwrap(), key);
    }

    #[test]
    fn a_storage_that_does_not_open_keeps_nothing() {
        let lost = Secrets::new(|| Err(Error::BadStoreFormat("key is missing".into())));
        assert_eq!(lost.create("account"), Err(SecretError::Lost));
        let none = Secrets::new(phone_store);
        assert_eq!(none.create("account"), Err(SecretError::Unavailable));
    }
}
