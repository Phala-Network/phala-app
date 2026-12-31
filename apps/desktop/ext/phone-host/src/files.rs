//! Files the phone's share sheet takes to other apps and brings from them.

use std::{
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    time::Duration,
};

use chat_channel::on_network;
use nsh_core::{cache_dir, prelude::*};
use nsh_extra::share::{show, ShareAction, ShareRequest};
use uuid::Uuid;

#[cfg(target_os = "ios")]
use crate::shared;

/// In the app's private cache, which no backup includes.
const EXPORTS: &str = "exports";

/// One byte more than the shared UI takes, so that it says that a file is too large.
const MAX_SHARED: u64 = 50 * 1024 * 1024 + 1;

/// A shared file that nobody took in this time is left from an earlier run.
const LEFT: Duration = Duration::from_secs(60);

/// A file, or a text in UTF-8, which has no name.
#[derive(JsObject)]
pub struct SharedItem {
    pub name: Option<String>,
    pub content: Vec<u8>,
}

/// Files the user takes out of the app or brings in.
#[module]
pub struct PhoneFiles;

#[module]
impl PhoneFiles {
    /// Offers `content` as a file called `name` in the phone's share sheet.
    /// Whether it was shared for certain: closing the sheet is no error, and
    /// Android tells only which app the user chose, not what came of it.
    pub async fn share(name: String, content: Vec<u8>) -> Result<bool, JsError> {
        let exports = exports().ok_or_else(not_shared)?;
        let folder = exports.join(Uuid::new_v4().to_string());
        let written = {
            let folder = folder.clone();
            on_disk(move || write(&folder, &name, &content)).await
        };
        // Errors may name the file, which has the chat's title, so none is passed on.
        let shared = match written {
            Ok(path) => show(ShareRequest::new().file(path)).await.ok(),
            Err(_) => None,
        };
        let chosen = matches!(&shared, Some(outcome) if outcome.action == ShareAction::Shared);
        // On Android the chosen app reads the file later. `clean` deletes that
        // one at the next start.
        let in_use = cfg!(target_os = "android") && chosen;
        if !in_use {
            // What cannot be deleted now is deleted at the next start.
            let _ = on_disk(move || fs::remove_dir_all(folder)).await;
        }
        shared.map(|_| chosen && !in_use).ok_or_else(not_shared)
    }

    /// Reads a file another app shared to this one, and deletes the copy that
    /// the system made for it. A file anywhere else is refused.
    pub async fn take(path: String) -> Result<Vec<u8>, JsError> {
        let inbox = inbox();
        on_disk(move || take(&inbox.ok_or(io::ErrorKind::NotFound)?, Path::new(&path)))
            .await
            .map_err(|_| JsError::Error("The shared file could not be read.".to_owned()))
    }

    /// Takes one thing that the iPhone's share extension sealed for the app,
    /// until there is none. Android shares to the app itself.
    pub async fn next_shared() -> Result<Option<SharedItem>, JsError> {
        #[cfg(target_os = "ios")]
        return on_disk(crate::key_store::next_shared)
            .await
            .map(|item| item.map(|shared::Item { name, content }| SharedItem { name, content }))
            .map_err(|error| {
                tracing::warn!("Shared items: {error}");
                JsError::Error("What was shared could not be read.".to_owned())
            });
        #[cfg(not(target_os = "ios"))]
        Ok(None)
    }

    /// Deletes what earlier runs left. To be called once at the start.
    pub async fn clean() -> Result<(), JsError> {
        let (exports, inbox) = (exports(), inbox());
        on_disk(move || {
            let exports = exports.map_or(Ok(()), fs::remove_dir_all);
            // Android's copies are made in this process: an older one is of an earlier run.
            let age = running().map_or(LEFT, |running| running.min(LEFT));
            let inbox = inbox.map_or(Ok(()), |inbox| remove_left(&inbox, age));
            found(exports).and(found(inbox))
        })
        .await
        .map_err(|_| JsError::Error("Earlier files could not be deleted.".to_owned()))
    }
}

fn exports() -> Option<PathBuf> {
    cache_dir().map(|cache| cache.join(EXPORTS))
}

/// Where the system puts its copies of files that are shared to this app.
#[cfg(target_os = "android")]
fn inbox() -> Option<PathBuf> {
    // The app's cache is `nsh/<id>` in the folder where NSH keeps the copies.
    cache_dir().and_then(|cache| Some(cache.parent()?.parent()?.join("nsh-shared-files")))
}

#[cfg(not(target_os = "android"))]
fn inbox() -> Option<PathBuf> {
    std::env::home_dir().map(|home| home.join("Documents/Inbox"))
}

/// How long the app's process has been running.
#[cfg(target_os = "android")]
fn running() -> Option<Duration> {
    let millis = nsh::with_env(|env| {
        let now = env
            .call_static_method("android/os/SystemClock", "elapsedRealtime", "()J", &[])?
            .j()?;
        let start = env
            .call_static_method("android/os/Process", "getStartElapsedRealtime", "()J", &[])?
            .j()?;
        Ok(now - start)
    })
    .ok()?;
    u64::try_from(millis).ok().map(Duration::from_millis)
}

/// The iPhone's copies are made by the system, maybe before the app starts.
#[cfg(not(target_os = "android"))]
fn running() -> Option<Duration> {
    None
}

fn take(inbox: &Path, path: &Path) -> io::Result<Vec<u8>> {
    let (inbox, path) = (inbox.canonicalize()?, path.canonicalize()?);
    if !path.starts_with(&inbox) {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let mut content = Vec::new();
    let read =
        fs::File::open(&path).and_then(|file| file.take(MAX_SHARED).read_to_end(&mut content));
    fs::remove_file(&path)?;
    // Android's copies each have a folder of their own.
    if let Some(folder) = path.parent().filter(|folder| *folder != inbox) {
        fs::remove_dir(folder)?;
    }
    read.map(|_| content)
}

/// Deletes each entry that is older than `age`: a newer one may have started this run.
fn remove_left(inbox: &Path, age: Duration) -> io::Result<()> {
    for entry in fs::read_dir(inbox)? {
        let entry = entry?;
        let metadata = entry.metadata()?;
        if metadata.modified()?.elapsed().unwrap_or_default() < age {
            continue;
        }
        if metadata.is_dir() {
            fs::remove_dir_all(entry.path())?;
        } else {
            fs::remove_file(entry.path())?;
        }
    }
    Ok(())
}

/// Nothing there is nothing to delete.
fn found(result: io::Result<()>) -> io::Result<()> {
    match result {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

fn not_shared() -> JsError {
    JsError::Error("The file could not be shared.".to_owned())
}

/// In a folder of its own, so that the file keeps the name the user will see.
fn write(folder: &Path, name: &str, content: &[u8]) -> io::Result<PathBuf> {
    // A name, not a path that leads elsewhere.
    if Path::new(name).file_name() != Some(name.as_ref()) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    fs::create_dir_all(folder)?;
    let path = folder.join(name);
    fs::write(&path, content)?;
    Ok(path)
}

async fn on_disk<T: Send + 'static>(
    work: impl FnOnce() -> io::Result<T> + Send + 'static,
) -> io::Result<T> {
    on_network(async move { tokio::task::spawn_blocking(work).await })
        .await
        .map_err(io::Error::other)?
        .map_err(io::Error::other)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_export_keeps_its_name_and_stays_in_its_folder() {
        let folder = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let path = write(&folder, "旅行计划.md", "内容".as_bytes()).unwrap();
        assert_eq!(path, folder.join("旅行计划.md"));
        assert_eq!(fs::read_to_string(path).unwrap(), "内容");
        for name in ["", "..", "../a.md", "/a.md", "a/b.md", "a.md/"] {
            assert!(write(&folder, name, b"").is_err(), "{name:?}");
        }
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn a_shared_file_is_read_once_and_only_from_the_inbox() {
        let folder = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let inbox = folder.join("inbox");
        let shared = write(&inbox.join("1"), "计划.txt", "内容".as_bytes()).unwrap();
        let own = write(&folder, "key", b"secret").unwrap();
        assert_eq!(take(&inbox, &shared).unwrap(), "内容".as_bytes());
        assert!(!inbox.join("1").exists());
        assert!(take(&inbox, &shared).is_err());
        for outside in [own.clone(), inbox.join("../key")] {
            assert!(take(&inbox, &outside).is_err(), "{outside:?}");
        }
        assert!(own.exists());

        write(&inbox.join("2"), "a.txt", b"").unwrap();
        remove_left(&inbox, LEFT).unwrap();
        assert!(inbox.join("2").exists());
        remove_left(&inbox, Duration::ZERO).unwrap();
        assert!(!inbox.join("2").exists());
        fs::remove_dir_all(folder).unwrap();
    }
}
