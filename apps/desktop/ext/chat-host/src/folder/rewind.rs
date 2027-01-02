//! Only receipt IDs from this chat and this branch can enter a rewind.
//! Keep each step in the queue until its result is durable.
use super::*;
use create::{checkpoint, hash};
use edit::{partial, Open};
use journal::{Entry, Rewind};

fn covers(e: &Entry, chat: &str, runs: &[Value]) -> bool {
    e.chat == chat
        && !e.undone
        && (e.protected()
            || e.result
                .as_ref()
                .is_some_and(|r| e.moved() || r["error"].is_null()))
        && runs.iter().any(|r| r == &e.run)
}

fn open<'a>(grant: &'a Grant, entry: &'a Entry) -> io::Result<Open<'a>> {
    let id = entry.identity.clone().ok_or_else(denied)?;
    Open::new(grant, &entry.path, id, entry.kind == journal::Kind::Changed)
}

// A single step may move several files. Every step of a chain must
// be approved for the current file shown on the sheet.
fn agreed(e: &Entry, head: &Entry, approved: &Value) -> bool {
    approved[&e.step].as_array().is_some_and(|files| {
        files.iter().any(|file| {
            file["grant"] == e.grant
                && file["path"] == head.path
                && match file["action"].as_str() {
                    Some("trash") => true,
                    Some("back") => e.moved() || e.kind == journal::Kind::Changed,
                    _ => false,
                }
        })
    })
}

// A permanent conflict wins over a temporary one when several names
// must be released before the same file can go back.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Decision {
    Restore,
    Wait,
    Keep,
}

struct Candidate {
    chain: Vec<Entry>,
    decision: Decision,
}

impl Store<'_> {
    fn plan(
        &self,
        chat: &str,
        selected: impl Fn(&Entry) -> bool,
        rewind: Option<&Rewind>,
    ) -> io::Result<Vec<Candidate>> {
        let mut plan = vec![];
        let mut positions = HashMap::new();
        self.with(false, |_, p| {
            for e in p.journal.entries.iter().rev().filter(|e| selected(e)) {
                let id = e.identity.clone().ok_or_else(denied)?;
                let index = positions.entry(id).or_insert_with(|| {
                    plan.push(Candidate {
                        chain: vec![],
                        decision: Decision::Restore,
                    });
                    plan.len() - 1
                });
                plan[*index].chain.push(e.clone());
            }
            Ok(())
        })?;
        #[cfg(feature = "folder-move")]
        let mut needs = vec![];
        for Candidate { chain, decision } in &mut plan {
            // Only moves can release a return name. Other writes still
            // undergo their normal checks immediately before publication.
            if rewind.is_some() && !chain.iter().any(Entry::moved) {
                continue;
            }
            let head = &chain[0];
            let id = head.identity.as_ref().ok_or_else(denied)?;
            let queue = files::queue(id.clone())?;
            let _turn = queue.lock().map_err(|_| denied())?;
            let grant = match self.unbroken(chat, chain) {
                Ok(grant) => grant,
                Err(e) => {
                    *decision = match e.kind() {
                        io::ErrorKind::PermissionDenied | io::ErrorKind::InvalidData => {
                            Decision::Keep
                        }
                        _ => Decision::Wait,
                    };
                    continue;
                }
            };
            let checked = (|| -> io::Result<bool> {
                #[cfg(feature = "folder-move")]
                {
                    self.check_names(&grant, chain, None, |other| {
                        if !selected(other) {
                            return false;
                        }
                        let Some(owner) = other.identity.as_ref().and_then(|id| positions.get(id))
                        else {
                            return false;
                        };
                        needs.push((positions[id], *owner));
                        true
                    })?;
                    // An interrupted step may already be back at its original
                    // name or part way through a write. Let undo reconcile it.
                    if rewind.is_some_and(|r| r.writing(&head.temporary)) {
                        return Ok(true);
                    }
                    if head.moved() {
                        return moving::current(&grant.open()?, chain);
                    }
                }
                Ok(hash(&open(&grant, head)?.bytes()?) == head.hash)
            })();
            *decision = match checked {
                Ok(true) => Decision::Restore,
                Ok(false) => Decision::Keep,
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::InvalidData | io::ErrorKind::AlreadyExists
                    ) =>
                {
                    Decision::Keep
                }
                // The live error handler distinguishes a disconnected drive
                // from a missing file and offers the latter's saved original.
                Err(_) => Decision::Wait,
            };
        }
        // Propagate conflicts without touching disk again. An intact cycle
        // can still unwind in reverse journal order through its recorded name.
        #[cfg(feature = "folder-move")]
        loop {
            let mut changed = false;
            for &(file, owner) in &needs {
                if plan[file].decision < plan[owner].decision {
                    plan[file].decision = plan[owner].decision;
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }
        Ok(plan)
    }

    /// What Rewind would find now, before writing any file.
    pub fn preview(&self, chat: &str, runs: &[Value]) -> io::Result<Value> {
        let mut files = vec![];
        for Candidate { chain, decision } in self.plan(chat, |e| covers(e, chat, runs), None)? {
            let kept = decision != Decision::Restore;
            let steps: Vec<_> = chain.iter().map(|e| &e.step).collect();
            let created = chain.iter().any(|e| e.kind == journal::Kind::Made);
            let mut file = json!({"grant":chain[0].grant,"path":chain[0].path,"steps":steps,"created":created,"kept":kept,"waiting":decision == Decision::Wait});
            if let Some(first) = chain.iter().rev().find(|e| e.moved()) {
                file["restore"] = json!(first.origin());
                file["moves"] = json!(chain
                    .iter()
                    .filter(|e| e.moved())
                    .map(|e| (&e.step, &e.path))
                    .collect::<Vec<_>>());
            }
            files.push(file);
        }
        // Suppress the untouched tail even when no move was verified.
        #[cfg(feature = "folder-move")]
        self.with(false, |_, p| {
            for e in &p.journal.entries {
                if e.chat == chat
                    && runs.iter().any(|run| run == &e.run)
                    && e.undone
                    && matches!(e.kind, journal::Kind::Moved { armed: false, .. })
                {
                    files.push(json!({"untouched":true,"path":e.path,"steps":[e.step]}));
                }
            }
            Ok(())
        })?;
        Ok(Value::Array(files))
    }

    pub fn recovery(&self) -> io::Result<Value> {
        let pending = self.with(false, |_, p| {
            p.cleanup(self.values, &format!("chat folders.{}", self.account))?;
            Ok(p.journal
                .entries
                .iter()
                .filter(|e| e.result.is_none())
                .map(|e| {
                    (
                        e.chat.clone(),
                        e.run.clone(),
                        e.step.clone(),
                        e.path.clone(),
                    )
                })
                .collect::<Vec<_>>())
        })?;
        let mut waiting = HashMap::<String, Vec<String>>::new();
        for (chat, run, step, path) in pending {
            if self.outcome(&chat, &run, &step).is_err() {
                waiting.entry(chat).or_default().push(path);
            }
        }
        self.with(false, |_, p| {
            let mut review = HashMap::<&str, Vec<Value>>::new();
            let mut backups = Vec::new();
            for e in p.journal.entries.iter().filter(|e| e.protected()) {
                let at = e.at.duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default().as_millis();
                if e.uncertain {
                    review.entry(&e.chat).or_default().push(
                        json!({"path":e.path,"run":e.run,"step":e.step,"at":at})
                    );
                }
                let folder = p.grants.iter().find(|g| g.id == e.grant)
                    .map(|g| &g.path).or(e.folder.as_ref());
                let place = format!("chat folders.{}", self.account);
                let gone = !self.values.contains(&place, &e.keys()[0])?;
                backups.push(json!({
                    "chat": e.chat, "run": e.run, "step": e.step, "path": e.path,
                    "grant": e.grant, "waiting": !e.uncertain, "at": at, "gone": gone,
                    "folder": folder.and_then(|p| p.to_str()).unwrap_or_default()
                }));
            }
            Ok(json!({
                "rewinds": p.journal.rewinds, "review": review, "waiting": waiting, "backups": backups
            }))
        })
    }

    pub fn rewind(
        &self,
        chat: &str,
        id: &str,
        phase: &str,
        data: Option<Value>,
    ) -> io::Result<Value> {
        let queue = self.writer(&format!("rewind:{chat}"))?;
        let _turn = queue.lock().map_err(|_| denied())?;
        let reply = self.with(true, |_, p| {
            let j = &mut p.journal;
            if p.runs.values().any(|r| r.chat == chat) {
                return Err(denied());
            }
            if phase == "prepare" {
                if j.rewinds.contains_key(chat)
                    || j.entries
                        .iter()
                        .any(|e| e.chat == chat && e.moved() && e.result.is_none())
                {
                    return Err(denied());
                }
                let data = data.ok_or_else(denied)?;
                let runs = data["runs"].as_array().ok_or_else(denied)?;
                let approved = data["approved"].as_object().map(|_| &data["approved"]);
                let approved = approved.ok_or_else(denied)?;
                // What was not on the list stays as it is, and is named.
                let entries = j.entries.iter().filter(|e| covers(e, chat, runs));
                let mut heads = HashMap::new();
                let mut excluded = std::collections::HashSet::new();
                let mut skipped = vec![];
                for e in entries.clone().rev() {
                    let head = heads.entry(&e.identity).or_insert(e);
                    if !agreed(e, head, approved)
                        && excluded.insert(&e.identity)
                        && !skipped.contains(&head.path)
                    {
                        skipped.push(head.path.clone());
                    }
                }
                let remaining = entries
                    .filter(|e| !excluded.contains(&e.identity))
                    .map(|e| e.temporary.clone())
                    .collect();
                j.rewinds.insert(
                    chat.into(),
                    Rewind {
                        id: id.into(),
                        phase: "prepare".into(),
                        data,
                        remaining,
                        started: false,
                        writing: vec![],
                        paused: vec![],
                        pristine: true,
                        skipped,
                    },
                );
            }
            let record = j
                .rewinds
                .get_mut(chat)
                .filter(|r| r.id == id)
                .ok_or_else(denied)?;
            match (record.phase.as_str(), phase) {
                ("prepare", "prepare") => {}
                ("prepare" | "files" | "paused", "files") => {
                    if record.started {
                        record
                            .writing
                            .push(record.remaining.last().ok_or_else(denied)?.clone());
                        record.started = false;
                    }
                    record.phase = "files".into();
                    record.paused.clear();
                }
                ("paused", "endHere") => {
                    journal::offer(&mut j.entries, |e| record.writing(&e.temporary));
                    record.skipped.append(&mut record.paused);
                    record.writing.clear();
                    record.remaining.clear();
                    record.phase = "chat".into();
                }
                ("chat", "draft") => record.phase = "draft".into(),
                ("draft", "done") | ("prepare" | "files" | "paused", "cancel")
                    if phase == "done" || record.pristine =>
                {
                    j.rewinds.remove(chat);
                    return Ok(Value::Null);
                }
                _ => return Err(denied()),
            }
            Ok(json!(record))
        })?;
        checkpoint(phase);
        if phase != "files" {
            return Ok(reply);
        }
        #[cfg(feature = "folder-move")]
        let decisions = {
            let record = self.with(false, |_, p| {
                p.journal.rewinds.get(chat).cloned().ok_or_else(denied)
            })?;
            self.plan(
                chat,
                |e| record.remaining.contains(&e.temporary),
                Some(&record),
            )?
            .into_iter()
            .map(|file| (file.chain[0].identity.clone(), file.decision))
            .collect::<HashMap<_, _>>()
        };
        // Leave inaccessible chains in the durable queue. Try each at most
        // once on this pass so another folder can still make progress.
        let mut deferred = std::collections::HashSet::new();
        loop {
            let record = self.with(false, |_, p| {
                p.journal.rewinds.get(chat).cloned().ok_or_else(denied)
            })?;
            let Some(next) = record
                .remaining
                .iter()
                .rev()
                .find(|k| !deferred.contains(*k))
            else {
                let reply = self.with(true, |_, p| {
                    let record = p.journal.rewinds.get_mut(chat).ok_or_else(denied)?;
                    for e in &p.journal.entries {
                        if record.remaining.contains(&e.temporary)
                            && !record.paused.contains(&e.path)
                        {
                            record.paused.push(e.path.clone());
                        }
                    }
                    record.phase = if record.paused.is_empty() {
                        "chat"
                    } else {
                        "paused"
                    }
                    .into();
                    Ok(json!(record))
                })?;
                checkpoint("chat");
                return Ok(reply);
            };
            let chain = self.with(false, |_, p| {
                let entries = &p.journal.entries;
                let Some(entry) = entries.iter().find(|e| &e.temporary == next) else {
                    return Ok(vec![]);
                };
                Ok(entries
                    .iter()
                    .rev()
                    .filter(|e| {
                        e.identity == entry.identity && record.remaining.contains(&e.temporary)
                    })
                    .cloned()
                    .collect::<Vec<_>>())
            })?;
            let queue;
            let _turn;
            let skipped = if let Some(entry) = chain.first() {
                queue = files::queue(entry.identity.clone().ok_or_else(denied)?)?;
                _turn = queue.lock().map_err(|_| denied())?;
                #[cfg(feature = "folder-move")]
                let decision = *decisions.get(&entry.identity).ok_or_else(denied)?;
                #[cfg(not(feature = "folder-move"))]
                let decision = Decision::Restore;
                match self.undo(chat, &record, &chain, decision) {
                    Ok(skipped) => skipped,
                    Err(error) => {
                        let grant = self.with(false, |_, p| {
                            Ok(p.selected(chat)
                                .into_iter()
                                .find(|g| g.id == entry.grant)
                                .cloned())
                        })?;
                        if let Some(grant) = grant {
                            if error.kind() == io::ErrorKind::InvalidData
                                || matches!(entry.replaced(&grant), Ok(true))
                            {
                                if entry.kind == journal::Kind::Changed {
                                    self.with(true, |_, p| {
                                        journal::offer(&mut p.journal.entries, |e| {
                                            e.temporary == entry.temporary
                                        });
                                        Ok(())
                                    })?;
                                }
                            } else {
                                deferred.extend(chain.iter().map(|e| e.temporary.clone()));
                                continue;
                            }
                        }
                        true
                    }
                }
            } else {
                true
            };
            self.with(true, |_, p| {
                let r = p.journal.rewinds.get_mut(chat).ok_or_else(denied)?;
                r.remaining.retain(|k| k != next);
                r.writing.retain(|k| k != next);
                if skipped {
                    for entry in &chain {
                        r.remaining.retain(|key| key != &entry.temporary);
                        if !r.skipped.contains(&entry.path) {
                            r.skipped.push(entry.path.clone());
                        }
                    }
                } else if let Some(entry) =
                    p.journal.entries.iter_mut().find(|e| &e.temporary == next)
                {
                    entry.undone = true;
                    // Undoing an edit changes mtime. Carry the verified digest
                    // through the preceding moves instead of trusting the clock.
                    let digest = if entry.moved() {
                        &entry.hash
                    } else {
                        &entry.previous
                    }
                    .clone();
                    if !digest.is_empty() {
                        for e in chain.iter().skip(1).take_while(|e| e.moved()) {
                            if let Some(saved) = p
                                .journal
                                .entries
                                .iter_mut()
                                .find(|s| s.temporary == e.temporary)
                            {
                                saved.hash = digest.clone()
                            }
                        }
                    }
                }
                Ok(())
            })?;
            checkpoint("progress");
        }
    }

    fn unbroken(&self, chat: &str, chain: &[Entry]) -> io::Result<Grant> {
        let entry = &chain[0];
        // Check every link before touching even the newest version. A save
        // between two of our steps must not disappear during Rewind.
        for e in chain.iter().filter(|e| e.kind == journal::Kind::Changed) {
            if !self
                .values
                .contains(&format!("chat folders.{}", self.account), &e.keys()[0])?
            {
                return Err(io::ErrorKind::InvalidData.into());
            }
        }
        let mut previous = None;
        for e in chain.iter().filter(|e| !e.moved()) {
            if previous.is_some_and(|v| v != &e.hash) {
                return Err(denied());
            }
            previous = Some(&e.previous);
        }
        for pair in chain.windows(2) {
            let [newer, older] = pair else {
                return Err(denied());
            };
            #[cfg(feature = "folder-move")]
            if older.moved() && older.hash.is_empty() && newer.stamp != older.stamp {
                return Err(denied());
            }
            if newer.grant != older.grant || newer.origin() != older.path {
                return Err(denied());
            }
        }
        self.with(false, |_, p| {
            if p.journal.reserved(&entry.identity, Some(&entry.temporary)) {
                return Err(denied());
            }
            p.selected(chat)
                .into_iter()
                .find(|g| g.id == entry.grant)
                .cloned()
                .ok_or_else(denied)
        })
    }

    // The journal is already in reverse publication order. A later move
    // can still free an earlier name, including a swap through a third name.
    #[cfg(feature = "folder-move")]
    fn check_names(
        &self,
        grant: &Grant,
        chain: &[Entry],
        now: Option<&str>,
        mut pending: impl FnMut(&Entry) -> bool,
    ) -> io::Result<()> {
        if !chain.iter().any(Entry::moved) {
            return Ok(());
        }
        let root = grant.open()?;
        #[cfg(windows)]
        moving::stable_numbers(&root)?;
        for e in chain.iter().filter(|e| e.moved()) {
            if !moving::valid_pair(e.origin(), &e.path) {
                return Err(io::ErrorKind::InvalidData.into());
            }
            let at = match moving::occupant(&root, e.origin(), false) {
                Err(err) if err.kind() == io::ErrorKind::NotFound => {
                    // Never recreate a former parent the person removed.
                    root.check(&grant.path)?;
                    return Err(io::ErrorKind::AlreadyExists.into());
                }
                result => result?,
            };
            if at.is_none() || at == e.identity {
                continue;
            }
            let leaving = self.with(false, |_, p| {
                Ok(p.journal.entries.iter().any(|other| {
                    other.moved()
                        && other.grant == e.grant
                        && other.path == e.origin()
                        && other.identity == at
                        && pending(other)
                }))
            })?;
            if !leaving {
                return Err(io::ErrorKind::AlreadyExists.into());
            }
            if now == Some(&e.temporary) {
                return Err(io::ErrorKind::WouldBlock.into());
            }
        }
        Ok(())
    }

    fn undo(
        &self,
        chat: &str,
        record: &Rewind,
        chain: &[Entry],
        decision: Decision,
    ) -> io::Result<bool> {
        let entry = &chain[0];
        let grant = match self.unbroken(chat, chain) {
            Ok(grant) => grant,
            // A discontinuous history or another interrupted write already
            // protects this file. Neither will be fixed by reconnecting.
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied => return Ok(true),
            Err(error) => return Err(error),
        };
        match decision {
            Decision::Keep => return Ok(true),
            Decision::Wait => return Err(io::ErrorKind::WouldBlock.into()),
            Decision::Restore => {}
        }
        #[cfg(feature = "folder-move")]
        if let Err(error) = self.check_names(&grant, chain, Some(&entry.temporary), |e| {
            record.remaining.contains(&e.temporary)
        }) {
            if error.kind() == io::ErrorKind::AlreadyExists {
                return Ok(true);
            }
            return Err(error);
        }
        let started = record.writing(&entry.temporary);
        let intent = || {
            self.with(true, |_, p| {
                if !p.selected(chat).contains(&&grant) {
                    return Err(denied());
                }
                let r = p.journal.rewinds.get_mut(chat).ok_or_else(denied)?;
                if !started {
                    r.writing.push(entry.temporary.clone());
                }
                r.pristine = false;
                Ok(())
            })
        };
        #[cfg(feature = "folder-move")]
        if entry.moved() {
            return moving::undo(&grant, chain, started, intent);
        }
        let mut file = match open(&grant, entry) {
            Ok(file) => file,
            Err(e)
                if started
                    && entry.kind == journal::Kind::Made
                    && e.kind() == io::ErrorKind::NotFound =>
            {
                grant.open()?;
                return Ok(false);
            }
            Err(e) => return Err(e),
        };
        let actual = file.bytes()?;
        if hash(&actual) != entry.hash {
            if !started || entry.kind == journal::Kind::Made {
                return Ok(true);
            }
            let before = self.snapshot(entry, false)?;
            let after = self.snapshot(entry, true)?;
            if actual == before.as_bytes() {
                return Ok(false);
            }
            if !partial(&actual, after.as_bytes(), before.as_bytes()) {
                return Err(io::ErrorKind::InvalidData.into());
            }
        }
        intent()?;
        checkpoint("undo-intent");
        if entry.kind == journal::Kind::Changed {
            file.publish(&actual, self.snapshot(entry, false)?.as_bytes())?;
        } else if entry.kind == journal::Kind::Made {
            if file.bytes()? != actual {
                return Err(denied());
            }
            drop(file);
            // The default macOS backend runs a Finder script. Use the
            // native API so Rewind needs no automation access.
            #[cfg(target_os = "macos")]
            let trash = {
                use trash::macos::{DeleteMethod, TrashContextExtMacos};
                let mut context = trash::TrashContext::new();
                context.set_delete_method(DeleteMethod::NsFileManager);
                context
            };
            #[cfg(not(target_os = "macos"))]
            let trash = trash::TrashContext::new();
            trash
                .delete(grant.path.join(&entry.path))
                .map_err(|_| denied())?;
            checkpoint("trash");
        }
        Ok(false)
    }
}
