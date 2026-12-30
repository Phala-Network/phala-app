//! Files between the chat and the phone: an export handed to the phone's
//! share sheet, and the text of a PDF.

use std::{
    fs, io,
    path::{Path, PathBuf},
};

use nsh_core::{cache_dir, prelude::*};
use nsh_extra::share::{show, ShareAction, ShareRequest};
use uuid::Uuid;

use crate::channel::on_network;

/// In the app's private cache, which no backup includes.
const EXPORTS: &str = "exports";

/// Files the user takes out of the app or brings in.
#[module]
pub struct PhoneFiles;

#[module]
impl PhoneFiles {
    /// Offers `content` as a file called `name` in the phone's share sheet.
    /// Closing the sheet is not an error.
    pub async fn share(name: String, content: String) -> Result<(), JsError> {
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
        // Android says "shared" when the user chose an app, which reads the
        // file later. `clean` deletes that one at the next start.
        let in_use = cfg!(target_os = "android")
            && matches!(&shared, Some(outcome) if outcome.action == ShareAction::Shared);
        if !in_use {
            // What cannot be deleted now is deleted at the next start.
            let _ = on_disk(move || fs::remove_dir_all(folder)).await;
        }
        shared.map(drop).ok_or_else(not_shared)
    }

    /// Deletes the exports of earlier runs. To be called once at the start.
    pub async fn clean() -> Result<(), JsError> {
        let Some(exports) = exports() else {
            return Ok(());
        };
        match on_disk(move || fs::remove_dir_all(exports)).await {
            Err(error) if error.kind() != io::ErrorKind::NotFound => Err(JsError::Error(
                "Earlier exports could not be deleted.".to_owned(),
            )),
            _ => Ok(()),
        }
    }

    /// The text of a PDF. Rejects with a `code` for one that is `too-large`,
    /// has `too-many-pages` or `too-much-text`, is `too-slow` to read, needs a
    /// `password`, has `no-text`, or is `unreadable`.
    pub async fn pdf_text(pdf: Vec<u8>) -> Result<String, JsError> {
        let text = on_disk(move || Ok(pdf_text::read(pdf)))
            .await
            .unwrap_or(Err(pdf_text::PdfError::Unreadable));
        text.map_err(|error| {
            use pdf_text::PdfError::*;
            JsError::Error(error.to_string()).with_code(match error {
                TooLarge => "too-large",
                TooManyPages => "too-many-pages",
                TooMuchText => "too-much-text",
                TooSlow => "too-slow",
                Password => "password",
                NoText => "no-text",
                Unreadable => "unreadable",
            })
        })
    }
}

fn exports() -> Option<PathBuf> {
    cache_dir().map(|cache| cache.join(EXPORTS))
}

fn not_shared() -> JsError {
    JsError::Error("The file could not be shared.".to_owned())
}

/// In a folder of its own, so that the file keeps the name the user will see.
fn write(folder: &Path, name: &str, content: &str) -> io::Result<PathBuf> {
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
        let path = write(&folder, "旅行计划.md", "内容").unwrap();
        assert_eq!(path, folder.join("旅行计划.md"));
        assert_eq!(fs::read_to_string(path).unwrap(), "内容");
        for name in ["", "..", "../a.md", "/a.md", "a/b.md", "a.md/"] {
            assert!(write(&folder, name, "").is_err(), "{name:?}");
        }
        fs::remove_dir_all(folder).unwrap();
    }
}
