//! The picker supplies the only ambient path. Every descendant opens one component
//! at a time, relative to an open directory, without following links.
use std::{
    collections::HashMap,
    io::{self, Read},
    path::Path,
    sync::{Arc, LazyLock, Mutex, Weak},
};

use cap_fs_ext::{DirExt, FollowSymlinks, MetadataExt, OpenOptionsExt, OpenOptionsFollowExt};
use cap_std::fs::{Dir, Metadata, OpenOptions};
use serde::{Deserialize, Serialize};

pub(super) const MAX_BYTES: u64 = 10 * 1024 * 1024;
const ENTRIES: usize = 2000;
const FOUND: usize = 128;
const DEPTH: usize = 32;

fn refused() -> io::Error {
    io::ErrorKind::PermissionDenied.into()
}

fn require(ok: bool) -> io::Result<()> {
    ok.then_some(()).ok_or_else(refused)
}

#[derive(Serialize, Deserialize, PartialEq, Eq, Clone, Hash)]
pub(super) struct Identity {
    pub(super) device: u64,
    inode: u64,
    // NTFS can tunnel creation time from a previous occupant of a name.
    #[cfg(not(windows))]
    created: Option<std::time::SystemTime>,
}

pub(super) fn identity(meta: &Metadata) -> Identity {
    Identity {
        device: meta.dev(),
        inode: meta.ino(),
        #[cfg(not(windows))]
        created: meta.created().ok().map(|t| t.into_std()),
    }
}

// A file can be reached from several overlapping grants. Hold only its
// own queue while reading, even if the filesystem stops responding.
type Queues = HashMap<Identity, Weak<Mutex<()>>>;
pub(super) fn queue(id: Identity) -> io::Result<Arc<Mutex<()>>> {
    static QUEUES: LazyLock<Mutex<Queues>> = LazyLock::new(Mutex::default);
    let mut queues = QUEUES.lock().map_err(|_| refused())?;
    queues.retain(|_, queue| queue.strong_count() > 0);
    if let Some(queue) = queues.get(&id).and_then(Weak::upgrade) {
        return Ok(queue);
    }
    let queue = Arc::new(Mutex::new(()));
    queues.insert(id, Arc::downgrade(&queue));
    Ok(queue)
}

pub(super) struct Root {
    pub dir: Dir,
    pub id: Identity,
    #[cfg(all(feature = "folder-move", target_os = "macos"))]
    picked: std::path::PathBuf,
}

impl Root {
    pub fn open(picked: &Path) -> io::Result<Self> {
        let dir = Dir::open_ambient_dir(picked, cap_std::ambient_authority())?;
        let id = identity(&dir.dir_metadata()?);
        Ok(Self {
            dir,
            id,
            #[cfg(all(feature = "folder-move", target_os = "macos"))]
            picked: picked.into(),
        })
    }

    /// Never follow the old name to a replacement after the folder moved.
    pub fn check(&self, picked: &Path) -> io::Result<()> {
        require(Self::open(picked)?.id == self.id)
    }

    // Check the picked directory and each component after ruling out links.
    pub(super) fn visible(&self, _path: &str, _meta: &Metadata) -> io::Result<()> {
        #[cfg(all(feature = "folder-move", windows))]
        require(cap_fs_ext::OsMetadataExt::file_attributes(_meta) & 2 == 0)?;
        #[cfg(all(feature = "folder-move", target_os = "macos"))]
        finder_visible(&self.picked.join(_path), _meta.is_dir())?;
        Ok(())
    }

    pub(super) fn directory(&self, path: &str) -> io::Result<Dir> {
        self.walk(path, |_, _| Ok(()))
    }

    pub(super) fn walk(
        &self,
        path: &str,
        check: impl Fn(&Dir, &str) -> io::Result<()>,
    ) -> io::Result<Dir> {
        let mut here = self.dir.try_clone()?;
        #[cfg(all(feature = "folder-move", any(windows, target_os = "macos")))]
        self.visible("", &here.dir_metadata()?)?;
        if !path.is_empty() {
            require(path.len() <= 2048 && path.split('/').count() <= DEPTH)?;
            let mut end = 0;
            for name in path.split('/') {
                require(component(name))?;
                let before = here.symlink_metadata(name)?;
                require(before.is_dir() && plain(&before) && before.dev() == self.id.device)?;
                end += name.len();
                self.visible(&path[..end], &before)?;
                check(&here, name)?;
                end += 1;
                here = here.open_dir_nofollow(name)?;
                require(identity(&here.dir_metadata()?) == identity(&before))?;
            }
        }
        Ok(here)
    }

    pub(super) fn file(&self, path: &str) -> io::Result<(Dir, String, Metadata)> {
        require(document(path.rsplit('/').next().ok_or_else(refused)?))?;
        self.regular_file(path)
    }

    pub(super) fn regular_file(&self, path: &str) -> io::Result<(Dir, String, Metadata)> {
        let (parent, name) = path.rsplit_once('/').unwrap_or(("", path));
        require(!path.starts_with('/') && component(name))?;
        let dir = self.directory(parent)?;
        let meta = dir.symlink_metadata(name)?;
        require(regular(&meta) && meta.dev() == self.id.device && meta.len() <= MAX_BYTES)?;
        self.visible(path, &meta)?;
        Ok((dir, name.into(), meta))
    }

    #[cfg(test)]
    pub fn read(&self, path: &str, after_read: impl FnOnce()) -> io::Result<Vec<u8>> {
        self.read_checked(path, || Ok(()), after_read)
    }

    pub fn read_checked(
        &self,
        path: &str,
        check: impl FnOnce() -> io::Result<()>,
        after_read: impl FnOnce(),
    ) -> io::Result<Vec<u8>> {
        let (dir, name, before) = self.file(path)?;
        let queue = queue(identity(&before))?;
        let _turn = queue.lock().map_err(|_| refused())?;
        check()?;
        self.read_opened(path, dir, name, before, after_read)
    }

    // The caller owns the queue for this identity, including during publication.
    pub(super) fn read_opened(
        &self,
        path: &str,
        dir: Dir,
        name: String,
        before: Metadata,
        after_read: impl FnOnce(),
    ) -> io::Result<Vec<u8>> {
        let mut options = OpenOptions::new();
        options.read(true).follow(FollowSymlinks::No);
        // A FIFO swapped in since the check must never block the app.
        #[cfg(unix)]
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY);
        #[cfg(windows)]
        options.share_mode(1); // FILE_SHARE_READ
        let mut file = dir.open_with(name, &options)?;
        same(&before, &file.metadata()?)?;
        let mut bytes = Vec::new();
        (&mut file).take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
        after_read();
        require(bytes.len() as u64 == before.len())?;
        same(&before, &file.metadata()?)?;
        same(&before, &self.regular_file(path)?.2)?;
        Ok(bytes)
    }

    /// For text search, the app opens each candidate through the very same read.
    pub fn list(&self, path: &str, search: Option<&str>, all: bool) -> io::Result<List> {
        let mut found = List::default();
        // Additional file types must not displace documents or folders
        // that were already visible under the narrower permission.
        let mut extra = vec![];
        let query = search.map(str::to_lowercase);
        let mut visit = vec![path.to_owned()];
        let mut left = ENTRIES;
        while let Some(path) = visit.pop() {
            let dir = self.directory(&path)?;
            let before = dir.dir_metadata()?;
            for entry in dir.entries()? {
                if left == 0 || found.paths.len() == FOUND {
                    found.truncated = true;
                    break;
                }
                left -= 1;
                let Some(name) = entry?.file_name().to_str().map(String::from) else {
                    continue;
                };
                if !component(&name) {
                    continue;
                }
                let Ok(meta) = dir.symlink_metadata(&name) else {
                    continue;
                };
                if meta.dev() != self.id.device || !plain(&meta) {
                    continue;
                }
                let relative = if path.is_empty() {
                    name.clone()
                } else {
                    format!("{path}/{name}")
                };
                if relative.len() > 2048 || relative.split('/').count() > DEPTH {
                    found.truncated = true;
                    continue;
                }
                if self.visible(&relative, &meta).is_err() {
                    continue;
                }
                if meta.is_dir() {
                    if search.is_some() {
                        visit.push(relative);
                    } else {
                        found.paths.push(format!("{relative}/"));
                    }
                } else if regular(&meta)
                    && query
                        .as_ref()
                        .is_none_or(|q| name.to_lowercase().contains(q))
                {
                    if document(&name) && meta.len() <= MAX_BYTES {
                        found.paths.push(relative);
                    } else if all && visible(&relative) {
                        if extra.len() < FOUND {
                            extra.push(relative);
                        } else {
                            found.truncated = true;
                        }
                    }
                }
            }
            require(identity(&self.directory(&path)?.dir_metadata()?) == identity(&before))?;
            if left == 0 || found.paths.len() == FOUND {
                found.truncated = true;
                break;
            }
        }
        found.paths.sort();
        if all {
            extra.sort();
            found.truncated |= found.paths.len() + extra.len() > FOUND;
            found
                .paths
                .extend(extra.into_iter().take(FOUND - found.paths.len()));
            found.omitted = ENTRIES - left - found.paths.len();
        }
        Ok(found)
    }
}

#[derive(Default, Serialize)]
pub(super) struct List {
    pub paths: Vec<String>,
    pub truncated: bool,
    pub omitted: usize,
}

fn visible(_path: &str) -> bool {
    #[cfg(feature = "folder-move")]
    return super::destination::movable(_path);
    #[cfg(not(feature = "folder-move"))]
    false
}

fn plain(meta: &Metadata) -> bool {
    #[cfg(windows)]
    if cap_fs_ext::OsMetadataExt::file_attributes(meta) & 0x400 != 0 {
        return false;
    }
    !meta.is_symlink()
}

pub(super) fn regular(meta: &Metadata) -> bool {
    meta.is_file() && plain(meta) && meta.nlink() == 1
}

fn same(before: &Metadata, after: &Metadata) -> io::Result<()> {
    require(
        regular(after)
            && identity(before) == identity(after)
            && before.len() == after.len()
            && before.modified()? == after.modified()?,
    )?;
    #[cfg(unix)]
    {
        use cap_fs_ext::OsMetadataExt as Os;
        require(
            Os::ctime(before) == Os::ctime(after)
                && Os::ctime_nsec(before) == Os::ctime_nsec(after),
        )?;
    }
    Ok(())
}

pub(super) fn component(name: &str) -> bool {
    (1..=255).contains(&name.len())
        && !name.ends_with([' ', '.'])
        && !name.contains(['/', '\\', ':'])
        && !name.contains(char::is_control)
}

fn document(name: &str) -> bool {
    component(name)
        && name.rsplit_once('.').is_some_and(|(_, ext)| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "md" | "txt" | "csv" | "xlsx" | "docx" | "pdf"
            )
        })
}

#[cfg(all(feature = "folder-move", target_os = "macos"))]
#[allow(unsafe_code)]
fn finder_visible(path: &Path, directory: bool) -> io::Result<()> {
    use objc2_foundation::{
        NSArray, NSNumber, NSString, NSURLIsHiddenKey, NSURLIsPackageKey, NSURL,
    };
    let url = NSURL::fileURLWithPath_isDirectory(
        &NSString::from_str(path.to_str().ok_or_else(refused)?),
        directory,
    );
    // SAFETY: Foundation exports these immutable resource keys on all supported macOS versions.
    let keys = unsafe { [NSURLIsHiddenKey, NSURLIsPackageKey] };
    let keys = if directory { &keys[..] } else { &keys[..1] };
    let values = url
        .resourceValuesForKeys_error(&NSArray::from_slice(keys))
        .map_err(|_| refused())?;
    for key in keys {
        let value = values.objectForKey(key).ok_or_else(refused)?;
        require(
            !value
                .downcast_ref::<NSNumber>()
                .ok_or_else(refused)?
                .boolValue(),
        )?;
    }
    Ok(())
}
