//! The chats kept on this phone, one sealed file for each record and image.
//!
//! The key is random, of one account, and only in the phone's key storage. The
//! account, chat, id and revision are authenticated with the content, so a file
//! changed, renamed or moved does not open. A file replaced by its own older
//! copy is not noticed. The file names show the ids of chats and messages.

use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
};

use uuid::Uuid;
use zeroize::Zeroizing;

use crate::{
    records::{open_with, seal_with},
    secrets::{Secret, SecretError, Secrets},
};

const RECORD: &str = "record";
const IMAGE: &str = "image";
/// The revision, before the sealed content of a record.
const REVISION: usize = 4;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Record {
    pub chat: String,
    pub id: String,
    pub revision: u32,
    pub data: String,
}

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error(transparent)]
    Key(#[from] SecretError),
    #[error("A saved chat on this phone is damaged.")]
    Damaged,
    #[error("The phone could not read or save its chats.")]
    Io(#[from] io::Error),
    #[error("An id has characters that are not allowed.")]
    Id,
}

pub struct Store {
    secrets: &'static Secrets,
    account: String,
    folder: PathBuf,
    /// The key, once used. The lock also makes "compare, then write" one step.
    key: Mutex<Option<Arc<Secret>>>,
}

impl Store {
    pub fn new(
        secrets: &'static Secrets,
        chats: &Path,
        account: String,
    ) -> Result<Self, StoreError> {
        Ok(Self {
            folder: chats.join(checked(&account)?),
            secrets,
            account,
            key: Mutex::default(),
        })
    }

    /// The record of each chat that has the chat's own id. A damaged one comes
    /// without content, so that it can be counted and does not hide the others.
    pub fn heads(&self) -> Result<Vec<Record>, StoreError> {
        let key = self.key(&mut self.lock())?;
        let mut heads = Vec::new();
        for chat in names(&self.folder)? {
            heads.extend(match self.read(&key, &chat, &chat) {
                Err(StoreError::Damaged) => Some(Record {
                    id: chat.clone(),
                    chat,
                    revision: 0,
                    data: String::new(),
                }),
                head => head?,
            });
        }
        Ok(heads)
    }

    pub fn records(&self, chat: &str) -> Result<Vec<Record>, StoreError> {
        let key = self.key(&mut self.lock())?;
        let mut records = Vec::new();
        for name in names(&self.folder.join(checked(chat)?))? {
            if let Some((id, RECORD)) = name.rsplit_once('.') {
                records.extend(self.read(&key, chat, id)?);
            }
        }
        Ok(records)
    }

    pub fn record(&self, chat: &str, id: &str) -> Result<Option<Record>, StoreError> {
        let key = self.key(&mut self.lock())?;
        self.read(&key, chat, id)
    }

    /// Writes the next revision, or gives the stored one if it is not the one before.
    pub fn write(&self, record: &Record) -> Result<Option<Record>, StoreError> {
        let mut lock = self.lock();
        let key = self.key(&mut lock)?;
        if let Some(current) = self.read(&key, &record.chat, &record.id)? {
            if current.revision.checked_add(1) != Some(record.revision) {
                return Ok(Some(current));
            }
        }
        let place = self.place(RECORD, &record.chat, &record.id, record.revision);
        let sealed = seal_with(&key, &place, record.data.as_bytes()).map_err(|_| damaged())?;
        let path = self.path(&record.chat, &record.id, RECORD)?;
        publish(&path, &[&record.revision.to_be_bytes(), &sealed])?;
        Ok(None)
    }

    pub fn read_image(&self, chat: &str, id: &str) -> Result<Option<String>, StoreError> {
        let key = self.key(&mut self.lock())?;
        let Some(sealed) = read(&self.path(chat, id, IMAGE)?)? else {
            return Ok(None);
        };
        text(open_with(&key, &self.place(IMAGE, chat, id, 0), &sealed)).map(Some)
    }

    pub fn write_image(&self, chat: &str, id: &str, data: &str) -> Result<(), StoreError> {
        let mut lock = self.lock();
        let key = self.key(&mut lock)?;
        let sealed = seal_with(&key, &self.place(IMAGE, chat, id, 0), data.as_bytes())
            .map_err(|_| damaged())?;
        Ok(publish(&self.path(chat, id, IMAGE)?, &[&sealed])?)
    }

    pub fn remove(&self, chat: &str) -> Result<(), StoreError> {
        let _order = self.lock();
        Ok(remove_all(&self.folder.join(checked(chat)?))?)
    }

    /// Forgets the account's chats. The key goes first: what may remain stays unreadable.
    pub fn clear(&self) -> Result<(), StoreError> {
        let mut key = self.lock();
        *key = None;
        self.secrets.remove(&self.key_name())?;
        Ok(remove_all(&self.folder)?)
    }

    fn lock(&self) -> MutexGuard<'_, Option<Arc<Secret>>> {
        self.key.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn key_name(&self) -> String {
        format!("chats.{}", self.account)
    }

    /// A key is made only while there are no chats that need an earlier one.
    fn key(&self, kept: &mut Option<Arc<Secret>>) -> Result<Arc<Secret>, StoreError> {
        if let Some(key) = kept {
            return Ok(key.clone());
        }
        let name = self.key_name();
        let mut key = self.secrets.read(&name)?;
        if key.is_none() {
            if !names(&self.folder)?.is_empty() {
                return Err(SecretError::Lost.into());
            }
            keep_out_of_backups(self.folder.parent().unwrap_or(&self.folder))?;
            self.secrets.create(&name)?;
            key = self.secrets.read(&name)?;
        }
        let key = Arc::new(key.ok_or(SecretError::Unavailable)?);
        Ok(kept.insert(key).clone())
    }

    fn read(&self, key: &Secret, chat: &str, id: &str) -> Result<Option<Record>, StoreError> {
        let Some(file) = read(&self.path(chat, id, RECORD)?)? else {
            return Ok(None);
        };
        let (revision, sealed) = file
            .split_first_chunk::<REVISION>()
            .ok_or(StoreError::Damaged)?;
        let revision = u32::from_be_bytes(*revision);
        let place = self.place(RECORD, chat, id, revision);
        Ok(Some(Record {
            chat: chat.to_owned(),
            id: id.to_owned(),
            revision,
            data: text(open_with(key, &place, sealed))?,
        }))
    }

    /// Ids have no separator, so two places never read the same.
    fn place(&self, kind: &str, chat: &str, id: &str, revision: u32) -> Vec<u8> {
        format!("phone/1/{kind}/{}/{chat}/{id}/{revision}", self.account).into_bytes()
    }

    fn path(&self, chat: &str, id: &str, kind: &str) -> Result<PathBuf, StoreError> {
        let folder = self.folder.join(checked(chat)?);
        Ok(folder.join(format!("{}.{kind}", checked(id)?)))
    }
}

/// A backup would have the chats without their key, which stays on this phone.
/// Android's `allowBackup` in `nsh.json` covers the whole app.
fn keep_out_of_backups(folder: &Path) -> io::Result<()> {
    fs::create_dir_all(folder)?;
    #[cfg(target_os = "ios")]
    crate::ios::keep_out_of_backups(folder)?;
    Ok(())
}

/// Ids become file names, so none may lead elsewhere.
fn checked(id: &str) -> Result<&str, StoreError> {
    let allowed = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_';
    if id.is_empty() || id.len() > 128 || !id.bytes().all(allowed) {
        return Err(StoreError::Id);
    }
    Ok(id)
}

fn damaged() -> StoreError {
    StoreError::Damaged
}

fn text(
    opened: Result<Zeroizing<Vec<u8>>, crate::records::SealError>,
) -> Result<String, StoreError> {
    let mut content = opened.map_err(|_| damaged())?;
    String::from_utf8(std::mem::take(&mut *content)).map_err(|_| damaged())
}

/// `None` for a file that is not there.
fn read(path: &Path) -> io::Result<Option<Vec<u8>>> {
    present(fs::read(path))
}

/// The names in a folder, without what an interrupted write left.
fn names(folder: &Path) -> io::Result<Vec<String>> {
    let Some(entries) = present(fs::read_dir(folder))? else {
        return Ok(Vec::new());
    };
    let mut names = Vec::new();
    for entry in entries {
        if let Ok(name) = entry?.file_name().into_string() {
            if !name.starts_with('.') {
                names.push(name);
            }
        }
    }
    Ok(names)
}

fn remove_all(folder: &Path) -> io::Result<()> {
    present(fs::remove_dir_all(folder)).map(|_| ())
}

fn present<T>(result: io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// In one step: a crash leaves the old file or the new one.
fn publish(path: &Path, content: &[&[u8]]) -> io::Result<()> {
    let folder = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    fs::create_dir_all(folder)?;
    let unfinished = folder.join(format!(".{}", Uuid::new_v4()));
    let written = fs::File::create(&unfinished)
        .and_then(|mut file| {
            for part in content {
                io::Write::write_all(&mut file, part)?;
            }
            file.sync_all()
        })
        .and_then(|()| fs::rename(&unfinished, path));
    if written.is_err() {
        // The first error is the one to report.
        let _ = fs::remove_file(&unfinished);
    }
    written
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Phone(PathBuf, &'static Secrets);

    impl Phone {
        fn new() -> Self {
            let folder = std::env::temp_dir().join(Uuid::new_v4().to_string());
            let store = keyring_core::mock::Store::new().unwrap();
            Self(folder, Box::leak(Box::new(Secrets::with(store))))
        }

        /// As the app sees it after a start.
        fn store(&self, account: &str) -> Store {
            Store::new(self.1, &self.0, account.to_owned()).unwrap()
        }
    }

    impl Drop for Phone {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn record(chat: &str, id: &str, revision: u32, data: &str) -> Record {
        Record {
            chat: chat.to_owned(),
            id: id.to_owned(),
            revision,
            data: data.to_owned(),
        }
    }

    #[test]
    fn chats_are_there_after_a_restart_and_unreadable_in_the_files() {
        let phone = Phone::new();
        let store = phone.store("alice");
        assert_eq!(store.heads().unwrap(), []);
        let head = record("one", "one", 1, "秘密 title");
        let message = record("one", "message", 1, "秘密 text");
        assert_eq!(store.write(&head).unwrap(), None);
        assert_eq!(store.write(&message).unwrap(), None);
        store.write_image("one", "image", "秘密 pixels").unwrap();

        let store = phone.store("alice");
        assert_eq!(store.heads().unwrap(), std::slice::from_ref(&head));
        assert_eq!(store.records("one").unwrap().len(), 2);
        assert_eq!(store.record("one", "message").unwrap(), Some(message));
        assert_eq!(store.record("one", "none").unwrap(), None);
        let image = store.read_image("one", "image").unwrap();
        assert_eq!(image.as_deref(), Some("秘密 pixels"));
        for name in names(&phone.0.join("alice/one")).unwrap() {
            let file = fs::read(phone.0.join("alice/one").join(name)).unwrap();
            assert!(!String::from_utf8_lossy(&file).contains("秘密"));
        }

        assert_eq!(phone.store("bob").heads().unwrap(), []);
        store.remove("one").unwrap();
        assert_eq!(store.heads().unwrap(), []);
    }

    #[test]
    fn a_stale_write_changes_nothing() {
        let phone = Phone::new();
        let store = phone.store("alice");
        store.write(&record("one", "one", 1, "first")).unwrap();
        let second = record("one", "one", 2, "second");
        assert_eq!(store.write(&second).unwrap(), None);
        let stale = record("one", "one", 2, "other");
        assert_eq!(store.write(&stale).unwrap(), Some(second.clone()));
        assert_eq!(store.record("one", "one").unwrap(), Some(second));
    }

    #[test]
    fn a_changed_or_moved_file_does_not_open() {
        let phone = Phone::new();
        let store = phone.store("alice");
        store.write(&record("one", "a", 1, "text a")).unwrap();
        store.write(&record("one", "b", 1, "text b")).unwrap();
        let [a, b] = ["a", "b"].map(|id| phone.0.join(format!("alice/one/{id}.record")));
        let whole = fs::read(&a).unwrap();
        for at in 0..whole.len() {
            let mut changed = whole.clone();
            changed[at] ^= 1;
            fs::write(&a, changed).unwrap();
            let read = store.record("one", "a");
            assert!(matches!(read, Err(StoreError::Damaged)), "byte {at}");
        }
        store.write(&record("two", "two", 1, "head")).unwrap();
        fs::write(phone.0.join("alice/two/two.record"), "x").unwrap();
        store.write(&record("three", "three", 1, "head")).unwrap();
        let mut heads = store.heads().unwrap();
        heads.sort_by(|a, b| a.id.cmp(&b.id));
        assert_eq!(
            heads.iter().map(|head| &*head.data).collect::<Vec<_>>(),
            ["head", ""]
        );

        fs::write(&b, &whole).unwrap();
        assert!(matches!(store.record("one", "b"), Err(StoreError::Damaged)));
    }

    #[test]
    fn chats_without_their_key_are_lost_and_stay() {
        let phone = Phone::new();
        let head = record("one", "one", 1, "text");
        phone.store("alice").write(&head).unwrap();
        phone.1.remove("chats.alice").unwrap();
        let store = phone.store("alice");
        for result in [store.heads().map(drop), store.write(&head).map(drop)] {
            assert!(matches!(result, Err(StoreError::Key(SecretError::Lost))));
        }
        assert!(phone.0.join("alice/one/one.record").exists());
        // Only on the user's word.
        store.clear().unwrap();
        assert_eq!(store.heads().unwrap(), []);
    }

    #[test]
    fn an_id_cannot_lead_out_of_the_folder() {
        let phone = Phone::new();
        for id in ["", "..", "a/b", "a.b", "\0"] {
            let read = phone.store("alice").record(id, "a");
            assert!(matches!(read, Err(StoreError::Id)), "{id:?}");
        }
    }
}
