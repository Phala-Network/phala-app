//! Where the phone keeps the keys of the chat's sealed values.
//!
//! - iPhone: the data protection keychain. A key is in no backup and on no other
//!   device.
//! - Android: an AES-256-GCM key that never leaves the Android Keystore wraps
//!   each key; the app keeps only the wrapped form, out of every backup
//!   (`allowBackup` in `nsh.json`).
//!
//! An app deleted and installed again starts without keys on both.

use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
};

use chat_host::SealedValues;
use keyring_core::{CredentialStore, Error};
use nsh_core::data_dir;

struct Folders {
    data: PathBuf,
    copies: PathBuf,
}

static FOLDERS: OnceLock<Folders> = OnceLock::new();

/// NSH tells them only on its own thread, and keys are read on others.
pub(crate) fn find_folders() {
    if let (Some(data), Some(copies)) = (data_dir(), chat_host::copies()) {
        let _ = FOLDERS.set(Folders { data, copies });
    }
}

pub(crate) fn values() -> Result<SealedValues, String> {
    let Folders { data, copies } = FOLDERS.get().ok_or("There is no place for files.")?;
    let folder = data.join("chats");
    for folder in [&folder, copies] {
        keep_out_of_backups(folder).map_err(|error| error.to_string())?;
    }
    Ok(SealedValues::new(folder, || {
        open()
            .inspect_err(|error| tracing::warn!("Cannot open the phone's key store: {error}"))
            .ok()
    }))
}

/// A folder of the app that no backup has.
pub(crate) fn folder(name: &str) -> io::Result<PathBuf> {
    let Folders { data, .. } = FOLDERS.get().ok_or(io::ErrorKind::NotFound)?;
    let folder = data.join(name);
    keep_out_of_backups(&folder)?;
    Ok(folder)
}

/// A backup would have the chats without their key, which stays on this phone.
/// Android's `allowBackup` covers the whole app.
fn keep_out_of_backups(folder: &Path) -> io::Result<()> {
    fs::create_dir_all(folder)?;
    #[cfg(target_os = "ios")]
    crate::ios::keep_out_of_backups(folder)?;
    Ok(())
}

#[cfg(target_os = "android")]
fn open() -> Result<Arc<CredentialStore>, Error> {
    // The name of the file that has the wrapped keys.
    let config = std::collections::HashMap::from([("name", "phala-chat")]);
    Ok(android_native_keyring_store::Store::new_with_configuration(
        &config,
    )?)
}

#[cfg(target_os = "ios")]
fn open() -> Result<Arc<CredentialStore>, Error> {
    let store = apple_native_keyring_store::protected::Store::new()?;
    forget_earlier_install(store.as_ref())?;
    Ok(store)
}

/// The next thing that the share extension left. Its key is made at the first
/// call, before which the extension takes nothing.
#[cfg(target_os = "ios")]
pub(crate) fn next_shared() -> io::Result<Option<crate::shared::Item>> {
    use crate::shared::{new_key, next, publish_key};
    let folder = crate::ios::shared_folder().ok_or(io::ErrorKind::NotFound)?;
    keep_out_of_backups(&folder)?;
    let policy =
        std::collections::HashMap::from([("access-policy", "after-first-unlock-this-device-only")]);
    let entry = open()
        .and_then(|store| store.build(chat_host::KEY_SERVICE, "share extension", Some(&policy)))
        .map_err(io::Error::other)?;
    let key = match entry.get_secret() {
        Err(Error::NoEntry) => {
            let key = new_key();
            entry.set_secret(&key).map_err(io::Error::other)?;
            key
        }
        key => key.map_err(io::Error::other)?,
    };
    publish_key(&folder, &key)?;
    next(&folder, &key)
}

/// Headless tests have no key store.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn open() -> Result<Arc<CredentialStore>, Error> {
    Err(Error::NotSupportedByStore("not a phone".into()))
}

/// The keychain outlives a deleted app, and the app's files do not. So without
/// this file, whatever the keychain has is from an earlier install: the user
/// deleted that app and expects its chats and sign-in to be gone.
#[cfg(target_os = "ios")]
fn forget_earlier_install(store: &dyn keyring_core::api::CredentialStoreApi) -> Result<(), Error> {
    let failed = |error: io::Error| Error::NoStorageAccess(Box::new(error));
    let Folders { data, .. } = FOLDERS
        .get()
        .ok_or_else(|| Error::NotSupportedByStore("no folder".into()))?;
    fs::create_dir_all(data).map_err(failed)?;
    let installed = data.join("phala-chat.installed");
    if !installed.try_exists().map_err(failed)? {
        for entry in store.search(&std::collections::HashMap::from([(
            "service",
            chat_host::KEY_SERVICE,
        )]))? {
            entry.delete_credential()?;
        }
        fs::write(installed, []).map_err(failed)?;
    }
    Ok(())
}
