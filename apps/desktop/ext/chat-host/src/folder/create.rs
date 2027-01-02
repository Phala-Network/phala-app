//! A sealed intent precedes every attempt. Once recorded it can only be
//! reconciled, never retried, even when the target has since disappeared.
use super::*;
use cap_fs_ext::{FollowSymlinks, OpenOptionsExt, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions};
use files::{identity, regular};
use journal::{unverified, Entry, Journal};
use rust_xlsxwriter::Workbook;
use std::io::{Read, Seek, Write};

pub(super) const BYTES: usize = 64 * 1024;
const MAX_FILES: usize = 8;
const MAX_ATTEMPTS: usize = 32;

impl Journal {
    pub fn mode(&mut self, chat: String, manual: Option<bool>) -> bool {
        if let Some(value) = manual {
            self.manual = value;
            self.modes.insert(chat, value);
            return value;
        }
        *self.modes.entry(chat).or_insert(self.manual)
    }

    // If Allow and Deny race in two windows, the first journaled decision
    // wins. Never post a denial while another window is publishing the file.
    pub fn decision(&self, run: &str, step: &str, proposed: Value) -> io::Result<Value> {
        match self.find(run, step) {
            Some(entry) => entry.result.clone().ok_or_else(denied),
            None => Ok(proposed),
        }
    }

    pub(super) fn find(&self, run: &str, step: &str) -> Option<&Entry> {
        self.entries.iter().find(|e| e.run == run && e.step == step)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    folder: usize,
    path: String,
    content: Option<String>,
    rows: Option<Vec<Vec<String>>>,
}

// Only unambiguous decimal cells within Excel's 15-digit precision.
// Keep identifiers, explicit plus signs and formatted values verbatim.
fn spreadsheet_number(text: &str, allow_plus: bool) -> Option<f64> {
    let unsigned = match text.as_bytes().first() {
        Some(b'-') => &text[1..],
        Some(b'+') if allow_plus => &text[1..],
        _ => text,
    };
    let (whole, fraction) = unsigned.split_once('.').unwrap_or((unsigned, ""));
    if whole.is_empty() || (whole.len() > 1 && whole.starts_with('0')) || unsigned.ends_with('.') {
        return None;
    }
    let digits = whole.bytes().chain(fraction.bytes());
    if !digits.clone().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let significant = digits.skip_while(|&b| b == b'0').count();
    if significant > 15 {
        return None;
    }
    let value = text.parse::<f64>().ok()?;
    // A decimal too small for Excel must not turn into a zero.
    (value.is_normal() || significant == 0).then_some(value)
}

// Some importers split on a different delimiter even inside quoted cells.
// Keep plain signed numbers intact, including an explicit plus in CSV.
pub(super) fn csv_cell(cell: &str) -> String {
    if spreadsheet_number(cell, true).is_some() {
        return cell.to_owned();
    }
    let mut text = String::with_capacity(cell.len());
    let mut start = true;
    for c in cell.chars() {
        if matches!(c, ';' | '|' | '\t' | '\r' | '\n') {
            start = true;
        } else if start && !matches!(c, ' ' | '"') && !destination::invisible(c) {
            if matches!(c, '=' | '+' | '-' | '@' | '＝' | '＋' | '－' | '＠') {
                text.push('\'');
            }
            start = false;
        }
        text.push(c);
    }
    text
}

impl Input {
    fn bytes(self) -> io::Result<Vec<u8>> {
        let (_, name) = split(&self.path);
        let ext = name
            .rsplit_once('.')
            .ok_or_else(denied)?
            .1
            .to_ascii_lowercase();
        match (ext.as_str(), self.content, self.rows) {
            ("md" | "txt", Some(text), None) if !text.contains('\0') => Ok(text.into_bytes()),
            ("csv" | "xlsx", None, Some(rows))
                if !rows.is_empty() && rows.iter().all(|r| !r.is_empty() && r.len() <= 16384) =>
            {
                if ext == "csv" {
                    // RFC 4180. Quote every cell and keep formula prefixes literal.
                    let mut text = String::from("\u{feff}");
                    for row in rows {
                        for (index, cell) in row.into_iter().enumerate() {
                            if index > 0 {
                                text.push(',');
                            }
                            text.push('"');
                            text.push_str(&csv_cell(&cell).replace('"', "\"\""));
                            text.push('"');
                        }
                        text.push_str("\r\n");
                    }
                    return Ok(text.into_bytes());
                }
                let mut book = Workbook::new();
                let sheet = book.add_worksheet();
                for (r, row) in rows.into_iter().enumerate() {
                    for (c, text) in row.into_iter().enumerate() {
                        match spreadsheet_number(&text, false) {
                            Some(number) => sheet.write_number(r as u32, c as u16, number),
                            None => sheet.write_string(r as u32, c as u16, text),
                        }
                        .map_err(|_| denied())?;
                    }
                }
                book.save_to_buffer().map_err(|_| denied())
            }
            _ => Err(denied()),
        }
    }
}

pub(super) fn split(path: &str) -> (&str, &str) {
    path.rsplit_once('/').unwrap_or(("", path))
}
pub(super) fn hash(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}
pub(super) fn refused(step: &str, text: &str) -> Value {
    json!({"step":step,"text":text,"error":"refused"})
}
fn success(step: &str) -> Value {
    json!({"step":step,"text":"Created."})
}

impl Store<'_> {
    // Writers and recovery of the same run share one queue across windows.
    // Separate chats compete at the exclusive publish operation.
    pub(super) fn writer(&self, run: &str) -> io::Result<Arc<Mutex<()>>> {
        let mut handles = self.handles.lock().map_err(|_| denied())?;
        handles.writing.retain(|_, v| v.strong_count() > 0);
        if let Some(lock) = handles.writing.get(run).and_then(|v| v.upgrade()) {
            return Ok(lock);
        }
        let lock = Arc::new(Mutex::new(()));
        handles
            .writing
            .insert(run.to_owned(), Arc::downgrade(&lock));
        Ok(lock)
    }

    pub(super) fn note(&self, entry: &Entry) -> io::Result<()> {
        self.with(true, |_, p| {
            if let Some(saved) = p
                .journal
                .entries
                .iter_mut()
                .find(|e| e.temporary == entry.temporary)
            {
                *saved = entry.clone();
                if entry.uncertain {
                    journal::offer(&mut p.journal.entries, |e| e.temporary == entry.temporary);
                }
            } else if let (Some(result), Some(late)) = (
                &entry.result,
                p.journal.late(&entry.chat, &entry.run, &entry.step),
            ) {
                // Removal raced with publication. The writer knows the outcome.
                *late = result.clone();
            } else {
                return Err(denied());
            }
            Ok(())
        })
    }

    pub fn card(&self, chat: &str, run: &str, step: &str) -> io::Result<Vec<u8>> {
        let (entry, grant) = self.with(false, |_, p| {
            let entry = p
                .journal
                .find(run, step)
                .filter(|e| {
                    e.chat == chat
                        && !e.moved()
                        && !e.undone
                        && e.result.as_ref().is_some_and(|r| r["error"].is_null())
                })
                .ok_or_else(denied)?;
            let grant = p
                .selected(chat)
                .into_iter()
                .find(|g| g.id == entry.grant)
                .ok_or_else(denied)?;
            Ok((entry.clone(), grant.clone()))
        })?;
        let root = grant.open()?;
        let bytes = entry.verify(&root)?;
        root.check(&grant.path)?;
        self.with(false, |_, p| {
            if !p.selected(chat).contains(&&grant) {
                return Err(denied());
            }
            Ok(bytes)
        })
    }

    pub fn outcome(&self, chat: &str, run: &str, step: &str) -> io::Result<Value> {
        let queue = self.writer(run)?;
        let _turn = queue.lock().map_err(|_| denied())?;
        self.settle(chat, run, step)
    }

    pub(super) fn settle(&self, chat: &str, run: &str, step: &str) -> io::Result<Value> {
        let (pending, reply) = self.with(false, |_, p| {
            let Some(e) = p.journal.find(run, step).filter(|e| e.chat == chat) else {
                return Ok((None, p.journal.late(chat, run, step).cloned()));
            };
            if e.result.is_some() {
                return Ok((None, e.result.clone()));
            }
            let grant = p
                .selected(chat)
                .into_iter()
                .find(|g| g.id == e.grant)
                .cloned();
            Ok((Some((e.clone(), grant)), None))
        })?;
        let Some((mut entry, grant)) = pending else {
            return Ok(reply.unwrap_or_default());
        };
        if entry.kind == journal::Kind::Changed {
            #[cfg(feature = "folder-edit")]
            return self.reconcile(entry, grant);
            #[cfg(not(feature = "folder-edit"))]
            return Err(denied());
        }
        #[cfg(feature = "folder-move")]
        if entry.moved() {
            return self.settle_moves(&entry, grant);
        }
        let verified = grant.ok_or_else(denied).and_then(|grant| {
            let root = grant.open().map_err(|_| denied())?;
            let (parent, _) = split(&entry.path);
            let dir = root.directory(parent).map_err(|_| denied())?;
            entry.clean(&dir);
            entry.verify(&root)
        });
        let answer = match verified {
            Ok(_) => success(step),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                refused(step, "Interrupted. No new file found.")
            }
            Err(_) => unverified(step),
        };
        entry.result = Some(answer.clone());
        self.note(&entry)?;
        Ok(answer)
    }

    pub fn create(
        &self,
        run: &str,
        step: &str,
        input: Value,
        until: u64,
        approved: bool,
    ) -> io::Result<Value> {
        let queue = self.writer(run)?;
        let _turn = queue.lock().map_err(|_| denied())?;
        let (chat, exists, saved) = self.with(false, |_, p| {
            let s = p.runs.get(run).filter(|s| s.create).ok_or_else(denied)?;
            Ok((
                s.chat.clone(),
                p.journal.find(run, step).is_some(),
                s.results.get(step).cloned(),
            ))
        })?;
        if let Some(result) = saved {
            return Ok(result);
        }
        if exists {
            return self.settle(&chat, run, step);
        }
        if step.len() > 64 || input.to_string().len() > BYTES {
            return Ok(refused(step, "File too large."));
        }
        let Ok(input) = serde_json::from_value::<Input>(input) else {
            return Ok(refused(step, "Invalid document."));
        };
        let folder = input.folder;
        let path = input.path.clone();
        if !destination::relative(&path) {
            return Ok(refused(step, destination::REFUSAL));
        }
        let Ok(bytes) = input.bytes() else {
            return Ok(refused(
                step,
                "Invalid document. Use content for text or rows for tables.",
            ));
        };
        if bytes.len() > BYTES {
            return Ok(refused(step, "File too large."));
        }
        let (grant, token) = self.with(false, |_, p| {
            Ok((p.grant(run, folder, until)?.clone(), p.runs[run].token()))
        })?;
        if grant.scope < Scope::Create {
            return Ok(refused(
                step,
                "Ask for permission to create files in this folder.",
            ));
        }
        let Ok(resolved) = std::fs::canonicalize(&grant.path) else {
            return Ok(refused(step, "Could not open this folder."));
        };
        #[cfg(windows)]
        if !destination::local(&grant.path) || !destination::local(&resolved) {
            return Ok(refused(
                step,
                "Cannot create files on a network drive. Choose a local folder.",
            ));
        }
        if !destination::root(&grant.path) || !destination::root(&resolved) {
            return Ok(refused(step, destination::REFUSAL));
        }
        let mut entry = Entry {
            kind: journal::Kind::Made,
            #[cfg(feature = "folder-move")]
            stamp: None,
            size: 0,
            previous: String::new(),
            undone: false,
            uncertain: false,
            at: SystemTime::now(),
            chat,
            run: run.into(),
            step: step.into(),
            grant: grant.id.clone(),
            folder: None,
            path,
            hash: hash(&bytes),
            temporary: format!(".{}.tmp", Uuid::new_v4()),
            identity: None,
            result: None,
        };
        let grant_chat = entry.chat.clone();
        let check = |p: &mut Permissions| {
            let current = p.grant(run, folder, until)?;
            if current.scope < Scope::Create
                || current.id != grant.id
                || current.path != grant.path
                || p.runs[run].token() != token
                || !p.runs[run].create
                || (!approved && p.journal.mode(grant_chat.clone(), None))
            {
                return Err(denied());
            }
            Ok(())
        };
        let declined = self.with(true, |_, p| {
            check(p)?;
            if let Some(saved) = p.runs[run].results.get(step) {
                return Ok(Some(saved.clone()));
            }
            let attempts = p.journal.entries.iter().filter(|e| e.run == run);
            if attempts.clone().count() >= MAX_ATTEMPTS {
                return Ok(Some(refused(
                    step,
                    "Limit of 32 creation attempts reached.",
                )));
            }
            if attempts
                .filter(|e| {
                    e.kind == journal::Kind::Made
                        && e.result.as_ref().is_none_or(|r| r["error"].is_null())
                })
                .count()
                >= MAX_FILES
            {
                return Ok(Some(refused(step, "Limit of eight new files reached.")));
            }
            p.journal.entries.push(entry.clone());
            Ok(None)
        })?;
        if let Some(result) = declined {
            return Ok(result);
        }
        checkpoint("intent");
        let result = entry.write(self, &grant, &bytes, || self.with(false, |_, p| check(p)));
        let answer = match result {
            Ok(()) => success(step),
            #[cfg(windows)]
            Err(error) if error.kind() == io::ErrorKind::InvalidFilename => {
                refused(step, destination::REFUSAL)
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                refused(step, "Name already in use. Choose another name.")
            }
            Err(_) if entry.identity.is_some() => return self.settle(&entry.chat, run, step),
            Err(_) => refused(
                step,
                "Could not create the file. Check the folder and available space.",
            ),
        };
        entry.result = Some(answer.clone());
        self.note(&entry)?;
        checkpoint("result");
        Ok(answer)
    }
}

impl Entry {
    fn clean(&self, dir: &Dir) {
        if let Ok(meta) = dir.symlink_metadata(&self.temporary) {
            if self.identity.as_ref() == Some(&identity(&meta)) {
                let _ = dir.remove_file(&self.temporary);
            }
        }
    }

    fn verify(&self, root: &Root) -> io::Result<Vec<u8>> {
        let queue = files::queue(self.identity.clone().ok_or_else(denied)?)?;
        let _turn = queue.lock().map_err(|_| denied())?;
        self.verify_locked(root)
    }

    fn verify_locked(&self, root: &Root) -> io::Result<Vec<u8>> {
        let (dir, name, meta) = root.file(&self.path)?;
        if self.identity.as_ref() != Some(&identity(&meta))
            || (self.kind == journal::Kind::Made && meta.len() > BYTES as u64)
        {
            return Err(denied());
        }
        let bytes = root.read_opened(&self.path, dir, name, meta, || {})?;
        if hash(&bytes) != self.hash
            || self.identity.as_ref() != Some(&identity(&root.file(&self.path)?.2))
        {
            return Err(denied());
        }
        Ok(bytes)
    }

    pub(super) fn write(
        &mut self,
        store: &Store,
        grant: &Grant,
        bytes: &[u8],
        check: impl Fn() -> io::Result<()>,
    ) -> io::Result<()> {
        let root = grant.open()?;
        let (parent, name) = split(&self.path);
        let dir = root.directory(parent)?;
        #[cfg(windows)]
        destination::opened(&root.dir, &dir, false)?;
        let directory = identity(&dir.dir_metadata()?);
        let mut options = OpenOptions::new();
        options
            .create_new(true)
            .read(true)
            .write(true)
            .follow(FollowSymlinks::No);
        #[cfg(unix)]
        options.mode(0o600);
        #[cfg(windows)]
        options.share_mode(1);
        check()?;
        let mut file = dir.open_with(&self.temporary, &options)?;
        checkpoint("allocated");
        let id = identity(&file.metadata()?);
        let queue = files::queue(id.clone())?;
        let _turn = queue.lock().map_err(|_| denied())?;
        self.identity = Some(id);
        let result = (|| {
            store.note(self)?;
            checkpoint("opened");
            let (first, second) = bytes.split_at(bytes.len() / 2);
            file.write_all(first)?;
            checkpoint("partial");
            file.write_all(second)?;
            checkpoint("written");
            file.sync_all()?;
            checkpoint("flushed");
            file.rewind()?;
            let mut actual = vec![];
            (&mut file)
                .take(BYTES as u64 + 1)
                .read_to_end(&mut actual)?;
            if actual != bytes {
                return Err(denied());
            }
            checkpoint("readback");
            drop(file);
            root.check(&grant.path)?;
            let meta = dir.symlink_metadata(&self.temporary)?;
            if !regular(&meta)
                || self.identity.as_ref() != Some(&identity(&meta))
                || identity(&root.directory(parent)?.dir_metadata()?) != directory
            {
                return Err(denied());
            }
            #[cfg(windows)]
            destination::opened(&root.dir, &dir, false)?;
            check()?;
            #[cfg(unix)]
            rustix::fs::renameat_with(
                &dir,
                &self.temporary,
                &dir,
                name,
                rustix::fs::RenameFlags::NOREPLACE,
            )?;
            #[cfg(windows)]
            dir.hard_link(&self.temporary, &dir, name)?;
            checkpoint("published");
            #[cfg(windows)]
            dir.remove_file(&self.temporary)?;
            #[cfg(unix)]
            dir.open(".")?.sync_all()?;
            checkpoint("directory");
            self.verify_locked(&root)?;
            root.check(&grant.path)?;
            checkpoint("verified");
            Ok(())
        })();
        if result.is_err() {
            self.clean(&dir);
        }
        result
    }
}

pub(super) fn checkpoint(_stage: &str) {
    #[cfg(test)]
    if std::env::var("CHAT_TEST_KILL").as_deref() == Ok(_stage) {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static VISIT: AtomicUsize = AtomicUsize::new(1);
        if VISIT.fetch_add(1, Ordering::Relaxed)
            == std::env::var("CHAT_TEST_VISIT")
                .ok()
                .and_then(|s| s.parse().ok())
                .unwrap_or(1)
        {
            std::process::abort();
        }
    }
}
