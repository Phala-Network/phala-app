//! One review and result per plan, one identity and undo receipt per file.
//! No file contents are needed for a rename. Never emulate it with copy/delete.
use super::*;
use cap_std::fs::Dir;
use create::{checkpoint, hash, refused, split};
use files::{identity, regular};
use journal::{Entry, Kind::Moved};
use std::collections::HashSet;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    folder: usize,
    moves: Vec<Pair>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Pair {
    from: String,
    to: String,
}

fn directory(root: &Root, path: &str) -> io::Result<Dir> {
    let dir = root.directory(path)?;
    #[cfg(windows)]
    destination::opened(&root.dir, &dir)?;
    Ok(dir)
}

// An alias is not proof that a case-only rename actually took place.
// Require the stored spelling, allowing macOS canonical decomposition.
fn source(root: &Root, path: &str) -> io::Result<(Dir, Identity, (u64, SystemTime))> {
    let (parent, name) = split(path);
    let dir = directory(root, parent)?;
    let meta = dir.symlink_metadata(name)?;
    #[cfg(windows)]
    if cap_fs_ext::OsMetadataExt::file_attributes(&meta) & 2 != 0 {
        return Err(denied());
    }
    let id = identity(&meta);
    if !regular(&meta) || id.device != root.id.device {
        return Err(denied());
    }
    #[cfg(any(windows, target_os = "macos"))]
    {
        let nfc = icu_normalizer::ComposingNormalizer::new_nfc();
        if !dir.entries()?.any(|e| {
            e.is_ok_and(|e| {
                e.file_name()
                    .to_str()
                    .is_some_and(|s| nfc.normalize(s) == nfc.normalize(name))
            })
        }) {
            return Err(denied());
        }
    }
    Ok((dir, id, stamp(&meta)?))
}

pub(super) fn stamp(meta: &cap_std::fs::Metadata) -> io::Result<(u64, SystemTime)> {
    Ok((meta.len(), meta.modified()?.into_std()))
}

pub(super) fn free(root: &Root, path: &str, id: &Identity, create: bool) -> io::Result<()> {
    let (parent, name) = split(path);
    match directory(root, parent).and_then(|d| d.symlink_metadata(name)) {
        Err(e)
            if e.kind() == io::ErrorKind::NotFound
                && (create || directory(root, parent).is_ok()) =>
        {
            Ok(())
        }
        Ok(meta) if regular(&meta) && &identity(&meta) == id => Ok(()),
        _ => Err(denied()),
    }
}

fn rename(
    root: &Root,
    grant: &Grant,
    entry: &Entry,
    undo: bool,
    check: impl FnOnce() -> io::Result<()>,
) -> io::Result<()> {
    let Moved { from, .. } = &entry.kind else {
        return Err(denied());
    };
    let (old, new) = if undo {
        (&entry.path, from)
    } else {
        (from, &entry.path)
    };
    let dest = directory(root, split(new).0)?;
    let (src, id, actual) = source(root, old)?;
    if Some(&id) != entry.identity.as_ref()
        || (entry.hash.is_empty() && Some(actual) != entry.stamp)
    {
        return Err(denied());
    }
    root.check(&grant.path)?;
    check()?;
    // A slow grant check or directory listing can outlive the original name.
    let last = src.symlink_metadata(split(old).1)?;
    if !regular(&last) || identity(&last) != id || stamp(&last)? != actual {
        return Err(denied());
    }
    #[cfg(unix)]
    {
        rustix::fs::renameat_with(
            &src,
            split(old).1,
            &dest,
            split(new).1,
            rustix::fs::RenameFlags::NOREPLACE,
        )?;
        checkpoint("renamed");
        src.open(".")?.sync_all()?;
        dest.open(".")?.sync_all()?;
    }
    #[cfg(windows)]
    {
        let long = |dir: &Dir| winx::file::get_file_path(&dir.try_clone()?.into_std_file());
        renamore::rename_exclusive(
            long(&src)?.join(split(old).1),
            long(&dest)?.join(split(new).1),
        )?;
        checkpoint("renamed");
    }
    root.check(&grant.path)?;
    if source(root, new)?.1 != id {
        return Err(denied());
    }
    Ok(())
}

fn clean(root: &Root, entry: &Entry) {
    let Moved { dirs, .. } = &entry.kind else {
        return;
    };
    for (path, id) in dirs.iter().rev() {
        let (parent, name) = split(path);
        if let Ok(dir) = directory(root, parent) {
            if dir
                .symlink_metadata(name)
                .is_ok_and(|m| m.is_dir() && identity(&m) == *id)
            {
                // A nonempty folder belongs to its remaining users.
                let _ = dir.remove_dir(name);
            }
        }
    }
}

impl Store<'_> {
    pub fn move_files(
        &self,
        run: &str,
        step: &str,
        input: Value,
        until: u64,
        expected: Option<String>,
        approved: bool,
    ) -> io::Result<Value> {
        let lock = self.writer(run)?;
        let _writer = lock.lock().map_err(|_| denied())?;
        let invalid = || {
            refused(
                step,
                "Cannot move these files. Check names, permissions and available space.",
            )
        };
        if step.len() > 64 || input.to_string().len() > create::BYTES {
            return Ok(invalid());
        }
        let Ok(plan) = serde_json::from_value::<Plan>(input) else {
            return Ok(invalid());
        };
        let (chat, grant, token, saved) = self.with(false, |_, p| {
            let r = p.runs.get(run).filter(|r| r.moving).ok_or_else(denied)?;
            Ok((
                r.chat.clone(),
                p.grant(run, plan.folder, until)?.clone(),
                r.token(),
                r.results.get(step).cloned(),
            ))
        })?;
        if let Some(saved) = saved {
            return Ok(saved);
        }
        let prior = self.settle(&chat, run, step)?;
        if !prior.is_null() {
            return Ok(prior);
        }
        let Ok(root) = grant.open() else {
            return Ok(invalid());
        };
        let resolved = std::fs::canonicalize(&grant.path)?;
        #[cfg(windows)]
        if !destination::local(&grant.path) || !destination::local(&resolved) {
            return Ok(invalid());
        }
        if !destination::root(&grant.path)
            || !destination::root(&resolved)
            || !(1..=32).contains(&plan.moves.len())
        {
            return Ok(invalid());
        }
        let mut ids = HashSet::new();
        let mut targets = HashSet::new();
        let mut entries = vec![];
        for Pair { from, to } in plan.moves {
            if !destination::relative(&from)
                || !destination::relative(&to)
                || from == to
                || !targets.insert(to.clone())
            {
                return Ok(invalid());
            }
            let Ok((_, id, stamp)) = source(&root, &from) else {
                return Ok(invalid());
            };
            if !ids.insert(id.clone()) || free(&root, &to, &id, true).is_err() {
                return Ok(invalid());
            }
            entries.push(Entry {
                at: SystemTime::now(),
                chat: chat.clone(),
                run: run.into(),
                step: step.into(),
                grant: grant.id.clone(),
                folder: None,
                path: to,
                identity: Some(id),
                stamp: Some(stamp),
                kind: Moved {
                    from,
                    dirs: vec![],
                    armed: false,
                },
                temporary: Uuid::new_v4().to_string(),
                hash: String::new(),
                previous: String::new(),
                undone: false,
                uncertain: false,
                result: None,
                size: 0,
            });
        }
        let digest = hash(&serde_json::to_vec(
            &entries
                .iter()
                .map(|e| (&e.grant, &e.identity, &e.kind, &e.path, e.stamp))
                .collect::<Vec<_>>(),
        )?);
        let Some(expected) = expected else {
            return Ok(json!({"expected":digest}));
        };
        if digest != expected || grant.scope != Scope::Move {
            return Ok(invalid());
        }
        let check = |p: &mut Permissions| {
            if p.grant(run, plan.folder, until)? != &grant
                || p.runs[run].token() != token
                || !p.runs[run].moving
                || (!approved && p.journal.mode(chat.clone(), None))
                || p.journal.working(&chat)
            {
                return Err(denied());
            }
            Ok(())
        };
        if let Some(answer) = self.with(true, |_, p| {
            check(p)?;
            if let Some(saved) = p.runs[run].results.get(step) {
                return Ok(Some(saved.clone()));
            }
            if p.journal.entries.iter().filter(|e| e.run == run).count() + entries.len() > 32
                || entries
                    .iter()
                    .any(|e| p.journal.reserved(&e.identity, None))
            {
                return Ok(Some(invalid()));
            }
            p.journal.entries.extend(entries.clone());
            Ok(None)
        })? {
            return Ok(answer);
        }
        checkpoint("move-intent");
        let allowed = || self.with(false, |_, p| check(p));
        for entry in &mut entries {
            let queue = files::queue(entry.identity.clone().ok_or_else(denied)?)?;
            let _turn = queue.lock().map_err(|_| denied())?;
            if self.publish_move(&root, &grant, entry, allowed).is_err() {
                break;
            }
        }
        let result = self.settle(&chat, run, step)?;
        checkpoint("move-result");
        Ok(result)
    }

    fn publish_move(
        &self,
        root: &Root,
        grant: &Grant,
        e: &mut Entry,
        check: impl Fn() -> io::Result<()>,
    ) -> io::Result<()> {
        let mut parent = "";
        for (index, _) in e.path.match_indices('/') {
            let name = &e.path[parent.len()..index];
            let dir = directory(root, parent.trim_end_matches('/'))?;
            if let Err(err) = dir.symlink_metadata(name) {
                if err.kind() != io::ErrorKind::NotFound {
                    return Err(err);
                }
                root.check(&grant.path)?;
                check()?;
                dir.create_dir(name)?;
                let path = &e.path[..index];
                let id = identity(&directory(root, path)?.dir_metadata()?);
                if let Moved { dirs, .. } = &mut e.kind {
                    dirs.push((path.into(), id))
                }
                self.note(e)?;
                checkpoint("mkdir");
            }
            parent = &e.path[..=index];
        }
        if let Moved { armed, .. } = &mut e.kind {
            *armed = true
        }
        self.note(e)?;
        checkpoint("move-ready");
        rename(root, grant, e, false, check)
    }

    // After interruption observe only. Never start a remaining rename.
    pub fn settle_moves(&self, entry: &Entry, grant: Option<Grant>) -> io::Result<Value> {
        let grant = grant.ok_or_else(denied)?;
        let root = grant.open()?;
        let mut plan = self.with(false, |_, p| {
            Ok(p.journal
                .entries
                .iter()
                .filter(|e| e.run == entry.run && e.step == entry.step)
                .cloned()
                .collect::<Vec<_>>())
        })?;
        let mut moved = vec![];
        for (i, e) in plan.iter_mut().enumerate() {
            let queue = files::queue(e.identity.clone().ok_or_else(denied)?)?;
            let _turn = queue.lock().map_err(|_| denied())?;
            let done = matches!(e.kind, Moved { armed: true, .. })
                && source(&root, &e.path).is_ok_and(|(_, id, _)| Some(id) == e.identity);
            if done {
                moved.push(i + 1)
            } else {
                clean(&root, e)
            }
            e.undone = !done;
        }
        root.check(&grant.path)?;
        let result = if moved.len() == plan.len() {
            json!({"step":entry.step,"text":"Moved."})
        } else {
            refused(&entry.step,&format!("Could not verify the complete plan. Verified moves (numbered from 1): {moved:?}. Check the folder."))
        };
        self.with(true, |_, p| {
            for e in plan {
                let saved = p
                    .journal
                    .entries
                    .iter_mut()
                    .find(|s| s.temporary == e.temporary)
                    .ok_or_else(denied)?;
                saved.undone = e.undone;
                saved.result = Some(result.clone());
            }
            Ok(result)
        })
    }
}

pub(super) fn current(root: &Root, chain: &[Entry]) -> io::Result<bool> {
    let e = &chain[0];
    let (_, id, actual) = source(root, &e.path)?;
    if Some(&id) != e.identity.as_ref() || e.hash.is_empty() && Some(actual) != e.stamp {
        return Ok(false);
    }
    // Only bytes written by Chat participate in the content check.
    if let Some(write) = chain.iter().find(|e| !e.hash.is_empty()) {
        let (dir, name, meta) = root.regular_file(&e.path)?;
        if identity(&meta) != id
            || hash(&root.read_opened(&e.path, dir, name, meta, || {})?) != write.hash
        {
            return Ok(false);
        }
    }
    Ok(true)
}

pub(super) fn undo(
    grant: &Grant,
    chain: &[Entry],
    started: bool,
    intent: impl FnOnce() -> io::Result<()>,
) -> io::Result<bool> {
    let root = grant.open()?;
    let entry = &chain[0];
    if !(started
        && source(&root, entry.origin()).is_ok_and(|(_, id, _)| Some(id) == entry.identity))
    {
        if !current(&root, chain).unwrap_or(false) {
            root.check(&grant.path)?;
            return Ok(true);
        }
        intent()?;
        checkpoint("undo-intent");
        if let Err(error) = rename(&root, grant, entry, true, || Ok(())) {
            if error.kind() == io::ErrorKind::AlreadyExists {
                return Ok(true);
            }
            return Err(error);
        }
    }
    clean(&root, entry);
    checkpoint("removed-empty");
    Ok(false)
}
