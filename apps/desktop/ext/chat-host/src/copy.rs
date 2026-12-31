use std::{
    fs, io,
    io::Write,
    path::{Path, PathBuf},
    sync::Arc,
};

use nsh_core::{data_dir, prelude::*};
use private_fs::{publish, Publish};
use uuid::Uuid;

use crate::failure;

/// Stands for `/` in a file's name, as no key has one.
const SLASH: &str = "_";
/// What an interrupted write leaves.
const PART: &str = ".tmp";

/// Where all copies are.
pub fn copies() -> Option<PathBuf> {
    Some(place()?.join("chat-copy"))
}

/// Where this module keeps its files.
pub(crate) fn place() -> Option<PathBuf> {
    let dir = data_dir();
    // An app that nsh tests without a window has none. Each is a device of its own.
    #[cfg(feature = "test-folder")]
    let dir = dir.or_else(|| Some(std::env::temp_dir().join(Uuid::new_v4().to_string())));
    dir
}

/// The copy of a vault's chats on this device: values as files, one each. They
/// are the service's ciphertext, so there is no encryption here.
#[class]
pub struct ChatCopy {
    files: Arc<Files>,
}

#[class]
impl ChatCopy {
    pub fn new(vault: String) -> Result<Self, JsError> {
        let vault: Uuid = vault.parse().map_err(|_| failure("failed", "No vault."))?;
        let dir = copies().ok_or_else(|| failure("failed", "There is no place for files."))?;
        Ok(Self {
            files: Arc::new(Files::new(dir.join(vault.to_string()))),
        })
    }

    pub async fn get(this: Instance<Self>, key: String) -> Result<Option<String>, JsError> {
        with_files(this, move |files| files.get(&key)).await
    }

    pub async fn set(this: Instance<Self>, key: String, value: String) -> Result<(), JsError> {
        with_files(this, move |files| files.set(&key, &value)).await
    }

    pub async fn remove(this: Instance<Self>, key: String) -> Result<(), JsError> {
        with_files(this, move |files| files.remove(&key)).await
    }

    /// The values of many keys in their order, `null` where there is none, as JSON.
    pub async fn get_all(this: Instance<Self>, keys: Vec<String>) -> Result<String, JsError> {
        with_files(this, move |files| json(&files.get_all(&keys)?)).await
    }

    /// The pairs of key and value whose key begins with one of the prefixes, as JSON.
    pub async fn entries(this: Instance<Self>, prefixes: Vec<String>) -> Result<String, JsError> {
        with_files(this, move |files| json(&files.entries(&prefixes)?)).await
    }

    /// Writes pairs of key and value, given as JSON, one after another. `null` removes.
    pub async fn write(this: Instance<Self>, changes: String) -> Result<(), JsError> {
        with_files(this, move |files| {
            files.write(&serde_json::from_str::<Vec<_>>(&changes)?)
        })
        .await
    }

    pub async fn keys(this: Instance<Self>) -> Result<Vec<String>, JsError> {
        with_files(this, Files::keys).await
    }
}

/// The copies of all vaults.
#[module]
pub struct ChatCopies;

#[module]
impl ChatCopies {
    /// Deletes them. Whoever still needs one reads the chats from the service again.
    pub async fn clear() -> Result<(), JsError> {
        let work = || gone(copies().map_or(Ok(()), fs::remove_dir_all));
        let done = chat_channel::on_network(async move { tokio::task::spawn_blocking(work).await });
        match done.await {
            Ok(Ok(Ok(()))) => Ok(()),
            _ => Err(failure(
                "failed",
                "The copy of the chats could not be deleted.",
            )),
        }
    }
}

async fn with_files<T: Send + 'static>(
    this: Instance<ChatCopy>,
    work: impl FnOnce(&Files) -> io::Result<T> + Send + 'static,
) -> Result<T, JsError> {
    let files = this.with(|this| this.files.clone());
    let done =
        chat_channel::on_network(
            async move { tokio::task::spawn_blocking(move || work(&files)).await },
        );
    match done.await {
        Ok(Ok(Ok(value))) => Ok(value),
        // The system's message has the path, which stays here.
        _ => Err(failure(
            "failed",
            "The copy of the chats could not be read or written.",
        )),
    }
}

fn json(value: &impl serde::Serialize) -> io::Result<String> {
    Ok(serde_json::to_string(value)?)
}

struct Files {
    dir: PathBuf,
}

impl Files {
    fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    fn path(&self, key: &str) -> io::Result<PathBuf> {
        let plain = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'/';
        if key.is_empty() || !key.bytes().all(plain) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        Ok(self.dir.join(key.replace('/', SLASH)))
    }

    fn get(&self, key: &str) -> io::Result<Option<String>> {
        match fs::read_to_string(self.path(key)?) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            read => read.map(Some),
        }
    }

    fn set(&self, key: &str, value: &str) -> io::Result<()> {
        let path = self.path(key)?;
        fs::create_dir_all(&self.dir)?;
        publish(&path, Publish::Replace, |file| {
            file.write_all(value.as_bytes())
        })
    }

    fn remove(&self, key: &str) -> io::Result<()> {
        gone(fs::remove_file(self.path(key)?))
    }

    fn get_all(&self, keys: &[String]) -> io::Result<Vec<Option<String>>> {
        keys.iter().map(|key| self.get(key)).collect()
    }

    fn entries(&self, prefixes: &[String]) -> io::Result<Vec<(String, String)>> {
        let mut entries = Vec::new();
        for key in self.keys()? {
            if prefixes.iter().any(|prefix| key.starts_with(prefix)) {
                // One that was removed meanwhile is none.
                if let Some(value) = self.get(&key)? {
                    entries.push((key, value));
                }
            }
        }
        Ok(entries)
    }

    /// In this order, so that what is last tells that all before it is there.
    fn write(&self, changes: &[(String, Option<String>)]) -> io::Result<()> {
        for (key, _) in changes {
            self.path(key)?;
        }
        for (key, value) in changes {
            match value {
                Some(value) => self.set(key, value)?,
                None => self.remove(key)?,
            }
        }
        Ok(())
    }

    fn keys(&self) -> io::Result<Vec<String>> {
        let entries = match fs::read_dir(&self.dir) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            entries => entries?,
        };
        let mut keys = Vec::new();
        for entry in entries {
            let name = entry?.file_name();
            let name = Path::new(&name).to_string_lossy();
            if !name.ends_with(PART) {
                keys.push(name.replace(SLASH, "/"));
            }
        }
        Ok(keys)
    }
}

fn gone(removed: io::Result<()>) -> io::Result<()> {
    match removed {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        removed => removed,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn values_are_kept_under_their_names_and_nowhere_else() {
        let dir = tempfile::tempdir().unwrap();
        let files = Files::new(dir.path().join("vault"));
        assert_eq!(files.keys().unwrap(), [""; 0]);
        files.set("record/a-1/b", "one").unwrap();
        files.set("record/a-1/b", "two").unwrap();
        files.set("cursor/", "3").unwrap();
        fs::write(dir.path().join("vault/.record_c.x.tmp"), "cut").unwrap();
        let mut keys = Files::new(dir.path().join("vault")).keys().unwrap();
        keys.sort();
        assert_eq!(keys, ["cursor/", "record/a-1/b"]);
        assert_eq!(files.get("record/a-1/b").unwrap().as_deref(), Some("two"));
        files.remove("record/a-1/b").unwrap();
        files.remove("record/a-1/b").unwrap();
        assert_eq!(files.get("record/a-1/b").unwrap(), None);
        let pair = |key: &str, value: Option<&str>| (key.to_owned(), value.map(str::to_owned));
        let changes = [
            pair("record/a-1/b", Some("one")),
            pair("record/a-2/b", Some("two")),
            pair("cursor/", None),
        ];
        files.write(&changes).unwrap();
        assert_eq!(
            files
                .entries(&["record/a-2/".into(), "cursor/".into()])
                .unwrap(),
            [("record/a-2/b".into(), "two".into())]
        );
        assert_eq!(
            files
                .get_all(&["cursor/".into(), "record/a-1/b".into()])
                .unwrap(),
            [None, Some("one".into())]
        );
        // One wrong key, and nothing is written.
        assert!(files
            .write(&[pair("cursor/", Some("4")), pair("../a", None)])
            .is_err());
        assert_eq!(files.get("cursor/").unwrap(), None);
        for outside in ["", "../a", "a_b", "a.tmp", "a\\b"] {
            assert!(files.set(outside, "x").is_err(), "{outside}");
        }
    }
}
