//! Never truncate on open. Intent and both versions are durable before
//! comparing the open file one last time and overwriting from offset zero.
use super::*;
use cap_fs_ext::{FollowSymlinks, OpenOptionsExt, OpenOptionsFollowExt};
use cap_std::fs::{File, OpenOptions};
use create::{checkpoint, hash, refused};
use files::{identity, queue, regular, MAX_BYTES};
use journal::Entry;
use std::io::{Read, Seek, Write};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    folder: usize,
    path: String,
    before: String,
    after: String,
}

impl Input {
    fn replace(&self, original: &str) -> Result<String, &'static str> {
        let text = original.strip_prefix('\u{feff}').unwrap_or(original);
        if text.contains('\0') || self.after.contains(['\0', '\r']) || self.before.contains('\r') {
            return Err("Use UTF-8 text without NUL and LF for line breaks.");
        }
        let eol = if text.contains("\r\n") {
            "\r\n"
        } else if text.contains('\r') {
            "\r"
        } else {
            "\n"
        };
        if text.split(eol).any(|s| s.contains(['\r', '\n'])) {
            return Err("Cannot preserve mixed line endings.");
        }
        let old = self.before.replace('\n', eol);
        let new = self.after.replace('\n', eol);
        let unique = "Read again and quote exactly one nonempty passage.";
        let at = text.find(&old).ok_or(unique)?;
        if old.is_empty()
            || text[at..]
                .chars()
                .next()
                .is_some_and(|c| text[at + c.len_utf8()..].contains(&old))
        {
            return Err(unique);
        }
        let changed = text.replacen(&old, &new, 1);
        if changed.starts_with('\u{feff}') || changed == text {
            return Err("Keep the byte order mark and supply different text.");
        }
        if self.path.to_ascii_lowercase().ends_with(".csv") {
            // Include both boundary cells, since deleting a separator can expose a formula.
            let separators = [',', ';', '|', '\t', '\r', '\n'];
            let start = text[..at].rfind(separators).map_or(0, |i| i + 1);
            let tail = &text[at + old.len()..];
            let end = at + tail.find(separators).unwrap_or(tail.len());
            // A different leading delimiter can turn literal text into a
            // separate formula cell for importers using that delimiter.
            fn cells(row: &str, separators: [char; 6]) -> impl Iterator<Item = (&str, &str)> {
                std::iter::once("")
                    .chain(row.matches(separators))
                    .zip(row.split(separators))
            }
            let mut prior = cells(&text[start..end + old.len()], separators);
            for (sep, cell) in cells(&changed[start..end + new.len()], separators) {
                if prior.next() == Some((sep, cell)) {
                    continue;
                }
                let value =
                    cell.trim_matches(|c| c == '"' || c == ' ' || destination::invisible(c));
                if create::csv_cell(value) != value {
                    return Err("CSV could contain a spreadsheet formula. Use literal values.");
                }
            }
        }
        let result = format!("{}{changed}", &original[..original.len() - text.len()]);
        if result.len() as u64 > MAX_BYTES {
            return Err("The changed document would exceed 10 MiB.");
        }
        Ok(result)
    }
}

pub(super) struct Open<'a> {
    pub root: Root,
    pub grant: &'a Grant,
    pub path: &'a str,
    pub id: Identity,
    file: File,
}

impl<'a> Open<'a> {
    // Call only while holding the identity queue.
    pub fn new(grant: &'a Grant, path: &'a str, id: Identity, write: bool) -> io::Result<Self> {
        let root = grant.open()?;
        let resolved = std::fs::canonicalize(&grant.path)?;
        if !destination::root(&grant.path)
            || !destination::root(&resolved)
            || !destination::relative(path)
        {
            return Err(denied());
        }
        #[cfg(windows)]
        if !destination::local(&grant.path) || !destination::local(&resolved) {
            return Err(denied());
        }
        let (dir, name, meta) = root.file(path)?;
        if identity(&meta) != id || meta.permissions().readonly() {
            return Err(denied());
        }
        #[cfg(unix)]
        if cap_fs_ext::OsMetadataExt::mode(&meta) & 0o6000 != 0 {
            return Err(denied());
        }
        let mut options = OpenOptions::new();
        options.read(true).write(write).follow(FollowSymlinks::No);
        #[cfg(unix)]
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY);
        #[cfg(windows)]
        options.share_mode(1);
        let file = dir.open_with(name, &options)?;
        let opened = Self {
            root,
            grant,
            path,
            id,
            file,
        };
        opened.check()?;
        Ok(opened)
    }

    pub fn check(&self) -> io::Result<()> {
        self.root.check(&self.grant.path)?;
        #[cfg(windows)]
        {
            let (dir, name, _) = self.root.file(self.path)?;
            destination::opened(&self.root.dir, &dir, false)?;
            let normalized = winx::file::get_file_path(&self.file.try_clone()?.into_std())?;
            if !normalized
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|long| long.eq_ignore_ascii_case(&name))
            {
                return Err(denied());
            }
        }
        let meta = self.file.metadata()?;
        if !regular(&meta)
            || identity(&meta) != self.id
            || identity(&self.root.file(self.path)?.2) != self.id
        {
            return Err(denied());
        }
        Ok(())
    }

    pub fn bytes(&mut self) -> io::Result<Vec<u8>> {
        self.file.rewind()?;
        let mut data = vec![];
        (&mut self.file)
            .take(MAX_BYTES + 1)
            .read_to_end(&mut data)?;
        self.check()?;
        if data.len() as u64 != self.file.metadata()?.len() {
            return Err(denied());
        }
        Ok(data)
    }

    pub fn publish(&mut self, from: &[u8], to: &[u8]) -> io::Result<()> {
        if self.bytes()? != from {
            return Err(denied());
        }
        self.write_verified(to)
    }

    fn write_verified(&mut self, to: &[u8]) -> io::Result<()> {
        checkpoint("compare");
        self.file.rewind()?;
        let (a, b) = to.split_at(to.len() / 2);
        self.file.write_all(a)?;
        checkpoint("prefix");
        self.file.write_all(b)?;
        checkpoint("overwrite");
        self.file.set_len(to.len() as u64)?;
        checkpoint("length");
        self.file.sync_all()?;
        checkpoint("sync");
        if self.bytes()? != to {
            return Err(denied());
        }
        checkpoint("verify");
        Ok(())
    }
}

// Exactly a prefix of the new bytes followed by the untouched old suffix.
// Growth writes directly at EOF, so there is no preallocated zero region.
pub(super) fn partial(actual: &[u8], from: &[u8], to: &[u8]) -> bool {
    let n = actual.iter().zip(to).take_while(|(a, b)| a == b).count();
    n > 0 && actual[n..] == from[n.min(from.len())..]
}

fn changed(step: &str) -> Value {
    json!({"step":step,"text":"Changed."})
}

impl Entry {
    // A disconnected drive tells us nothing about the document. Once the
    // original root opens, a missing name or another identity is conclusive.
    pub(super) fn replaced(&self, grant: &Grant) -> io::Result<bool> {
        let root = grant.open()?;
        let (parent, name) = self.path.rsplit_once('/').unwrap_or(("", &self.path));
        let missing = match root
            .directory(parent)
            .and_then(|d| d.symlink_metadata(name))
        {
            Ok(meta) => {
                !regular(&meta)
                    || Some(identity(&meta)) != self.identity
                    || (!self.moved() && meta.len() > MAX_BYTES)
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => true,
            Err(error) => return Err(error),
        };
        root.check(&grant.path)?;
        Ok(missing)
    }
}

impl Store<'_> {
    pub(super) fn snapshot(&self, entry: &Entry, intended: bool) -> io::Result<String> {
        if entry.kind != journal::Kind::Changed {
            return Err(denied());
        }
        let key = &entry.keys()[usize::from(intended)];
        match self
            .values
            .open_selected(&format!("chat folders.{}", self.account), Some(key))?
        {
            Opened::Ready { mut items, .. } => items
                .pop()
                .map(|(_, body)| body)
                .ok_or_else(|| io::ErrorKind::InvalidData.into()),
            _ => Err(denied()),
        }
    }

    pub fn edit(
        &self,
        run: &str,
        step: &str,
        input: Value,
        until: u64,
        approved: bool,
        before_compare: impl FnOnce(),
    ) -> io::Result<Value> {
        let lock = self.writer(run)?;
        let _writer = lock.lock().map_err(|_| denied())?;
        let chat = self.with(false, |_, p| {
            Ok(p.runs
                .get(run)
                .filter(|r| r.edit)
                .ok_or_else(denied)?
                .chat
                .clone())
        })?;
        let prior = self.settle(&chat, run, step)?;
        if !prior.is_null() {
            return Ok(prior);
        }
        if step.len() > 64 || input.to_string().len() > create::BYTES {
            return Ok(refused(step, "Change exceeds 64 KiB."));
        }
        let Ok(input) = serde_json::from_value::<Input>(input) else {
            return Ok(refused(step, "Invalid text change."));
        };
        if !destination::relative(&input.path) {
            return Ok(refused(step, destination::REFUSAL));
        }
        if !matches!(
            input.path.to_ascii_lowercase().rsplit('.').next(),
            Some("md" | "txt" | "csv")
        ) {
            return Ok(refused(
                step,
                "Only .md, .txt and .csv text may be changed.",
            ));
        }
        let key = format!("{}/{}", input.folder, input.path);
        let (grant, version, token) = self.with(false, |_, p| {
            let g = p.grant(run, input.folder, until)?;
            Ok((
                g.clone(),
                p.runs[run].versions.get(&key).cloned(),
                p.runs[run].token(),
            ))
        })?;
        if grant.scope < Scope::Change {
            return Ok(refused(
                step,
                "Ask for permission to change files in this folder.",
            ));
        }
        let inaccessible = || {
            refused(
                step,
                "Cannot safely change this file. Check the folder, links and write permissions.",
            )
        };
        let Ok((_, _, meta)) = grant.open().and_then(|root| root.file(&input.path)) else {
            return Ok(inaccessible());
        };
        let id = identity(&meta);
        let queue = queue(id.clone())?;
        let _turn = queue.lock().map_err(|_| denied())?;
        let Ok(mut file) = Open::new(&grant, &input.path, id.clone(), true) else {
            return Ok(inaccessible());
        };
        let original = file.bytes()?;
        checkpoint("backup");
        if version.as_ref() != Some(&hash(&original)) {
            return Ok(refused(
                step,
                "File changed or has not been read. Read it again.",
            ));
        }
        let Ok(before) = String::from_utf8(original) else {
            return Ok(refused(
                step,
                "Cannot preserve this encoding. Only UTF-8 text is supported.",
            ));
        };
        let after = match input.replace(&before) {
            Ok(text) => text,
            Err(reason) => return Ok(refused(step, reason)),
        };
        let mut entry = Entry {
            at: SystemTime::now(),
            chat: chat.clone(),
            run: run.into(),
            step: step.into(),
            grant: grant.id.clone(),
            folder: None,
            path: input.path.clone(),
            hash: hash(after.as_bytes()),
            temporary: Uuid::new_v4().to_string(),
            identity: Some(id),
            kind: journal::Kind::Changed,
            #[cfg(feature = "folder-move")]
            stamp: Some(moving::stamp(&file.file.metadata()?)?),
            previous: hash(before.as_bytes()),
            size: (before.len() + after.len()) as u64,
            result: None,
            undone: false,
            uncertain: false,
        };
        let check = |p: &mut Permissions| {
            if p.grant(run, input.folder, until)? != &grant
                || p.runs[run].token() != token
                || p.runs[run].versions.get(&key) != version.as_ref()
                || (!approved && p.journal.mode(chat.clone(), None))
                || p.journal.working(&chat)
            {
                return Err(denied());
            }
            Ok(())
        };
        if let Some(result) = self.with(true, |_, p| {
            check(p)?;
            if let Some(saved) = p.runs[run].results.get(step) {
                return Ok(Some(saved.clone()));
            }
            if p.journal.entries.iter().filter(|e| e.run == run).count() >= 32 {
                return Ok(Some(refused(step, "Folder step limit reached.")));
            }
            if p.journal.reserved(&entry.identity, None) {
                return Ok(Some(refused(step, "This file is waiting for recovery.")));
            }
            let used: u64 = p
                .journal
                .entries
                .iter()
                .filter(|e| e.chat == chat)
                .map(|e| e.size)
                .sum();
            if used + entry.size > 64 * 1024 * 1024 {
                return Ok(Some(refused(
                    step,
                    "This chat has reached its 64 MiB backup limit.",
                )));
            }
            for (key, body) in entry.keys().into_iter().zip([&before, &after]) {
                self.values
                    .set(&format!("chat folders.{}", self.account), &key, body)?;
            }
            checkpoint("copies");
            p.journal.entries.push(entry.clone());
            Ok(None)
        })? {
            return Ok(result);
        }
        checkpoint("edit-intent");
        before_compare();
        let (from, to) = (before, after);
        // A foreign save before we started cannot be a partial write of ours,
        // even when its first bytes happen to be the requested replacement.
        let answer = if self.with(false, |_, p| check(p)).is_err()
            || !file.bytes().is_ok_and(|bytes| bytes == from.as_bytes())
        {
            refused(step, "File or permission changed. Read again.")
        } else if file.write_verified(to.as_bytes()).is_err() {
            drop(file);
            drop(_turn);
            return self.settle(&chat, run, step);
        } else {
            changed(step)
        };
        entry.result = Some(answer.clone());
        self.note(&entry)?;
        checkpoint("edit-result");
        Ok(answer)
    }

    pub fn original(
        &self,
        chat: &str,
        run: &str,
        step: &str,
        context: bool,
    ) -> io::Result<Vec<u8>> {
        self.with(false, |_, p| {
            let e = p
                .journal
                .find(run, step)
                .filter(|e| {
                    e.chat == chat
                        && if context {
                            !e.undone
                                && !e.uncertain
                                && e.result.as_ref().is_some_and(|r| r["error"].is_null())
                                && p.selected(chat).iter().any(|g| g.id == e.grant)
                        } else {
                            e.protected()
                        }
                })
                .ok_or_else(denied)?;
            Ok(self.snapshot(e, false)?.into_bytes())
        })
    }

    pub fn reconcile(&self, mut entry: Entry, grant: Option<Grant>) -> io::Result<Value> {
        let grant = grant.as_ref().ok_or_else(denied)?;
        let id = entry.identity.clone().ok_or_else(denied)?;
        let queue = queue(id.clone())?;
        let _turn = queue.lock().map_err(|_| denied())?;
        let recover = || -> io::Result<Value> {
            let mut file = Open::new(grant, &entry.path, id, true)?;
            let actual = file.bytes()?;
            let digest = hash(&actual);
            if digest == entry.hash {
                file.file.sync_all()?;
                return Ok(changed(&entry.step));
            }
            if digest != entry.previous {
                let from = self.snapshot(&entry, false)?;
                if !partial(
                    &actual,
                    from.as_bytes(),
                    self.snapshot(&entry, true)?.as_bytes(),
                ) {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                self.with(false, |_, p| {
                    p.selected(&entry.chat)
                        .contains(&grant)
                        .then_some(())
                        .ok_or_else(denied)
                })?;
                file.publish(&actual, from.as_bytes())?;
            }
            Ok(refused(
                &entry.step,
                "Interrupted. Original file intact. Check available space and read again.",
            ))
        };
        let result = match recover() {
            Ok(result) => result,
            Err(error)
                if error.kind() == io::ErrorKind::InvalidData || entry.replaced(grant)? =>
            {
                entry.uncertain = true;
                refused(
                    &entry.step,
                    "Could not verify this change. Backup kept. Check the file.",
                )
            }
            Err(error) => return Err(error),
        };
        entry.result = Some(result.clone());
        self.note(&entry)?;
        Ok(result)
    }
}
