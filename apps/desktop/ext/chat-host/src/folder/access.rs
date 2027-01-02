//! The permissions lock never spans I/O on a user's drive. A slow drive can
//! hold a worker beyond the caller’s timeout, including during a recovery scan.
use super::*;
use std::{collections::HashSet, sync::mpsc, thread, time::Instant};
use tokio::sync::Semaphore;

const WAIT: Duration = Duration::from_secs(10);
static WORK: Semaphore = Semaphore::const_new(16);
static PROBES: Semaphore = Semaphore::const_new(16);

fn spawn(pool: &'static Semaphore, work: impl FnOnce() + Send + 'static) -> io::Result<()> {
    let slot = pool.try_acquire().map_err(|_| denied())?;
    thread::Builder::new().spawn(move || {
        let _slot = slot;
        work();
    })?;
    Ok(())
}

pub(super) fn bounded<T: Send + 'static>(
    work: impl FnOnce() -> io::Result<T> + Send + 'static,
) -> io::Result<T> {
    let (send, receive) = mpsc::channel();
    spawn(&WORK, move || {
        let _ = send.send(work());
    })?;
    receive.recv_timeout(WAIT).map_err(|_| denied())?
}

// Only an explicit refresh probes availability. A send checks just the
// folders of that chat. Listing permissions keeps no directory open.
pub(super) fn display(grants: Vec<Grant>, probe: bool) -> Value {
    let (send, receive) = mpsc::channel();
    let mut listed = vec![];
    for grant in grants {
        let index = listed.len();
        listed.push(json!({"id":grant.id,"name":grant.name,"path":grant.path,"scope":grant.scope,"chats":grant.chats,"available":false}));
        if probe {
            let send = send.clone();
            let _ = spawn(&PROBES, move || {
                if grant.open().is_ok() {
                    let _ = send.send(index);
                }
            });
        }
    }
    drop(send);
    let deadline = Instant::now() + Duration::from_millis(500);
    while let Ok(index) = receive.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
        listed[index]["available"] = true.into();
    }
    Value::Array(listed)
}

pub(super) struct Store<'a> {
    pub account: &'a str,
    pub values: &'a SealedValues,
    pub handles: &'a Mutex<Handles>,
}

impl<'a> Store<'a> {
    pub fn new(account: &'a str) -> io::Result<Self> {
        Ok(Self {
            account,
            values: values().ok().flatten().ok_or_else(denied)?,
            handles: &HANDLES,
        })
    }

    pub(super) fn with<T>(
        &self,
        save: bool,
        work: impl FnOnce(&mut Handles, &mut Permissions) -> io::Result<T>,
    ) -> io::Result<T> {
        let mut handles = self.handles.lock().map_err(|_| denied())?;
        let place = format!("chat folders.{}", self.account);
        let mut permissions = Permissions::load(self.values, &place)?;
        let attached = |p: &Permissions| {
            p.grants
                .iter()
                .flat_map(|g| g.chats.iter().cloned())
                .collect::<HashSet<_>>()
        };
        let before = save.then(|| attached(&permissions));
        let answer = work(&mut handles, &mut permissions)?;
        if let Some(before) = before {
            // A key loss on restart must not turn a folder question into a plain
            // one. Only the presence of a sealed, hash-named marker is needed.
            let after = attached(&permissions);
            for chat in after.difference(&before) {
                self.values.set(&place, &format!("attached.{chat}"), "")?;
            }
            permissions.save(self.values, &place)?;
            for chat in before.difference(&after) {
                self.values.remove(&place, &format!("attached.{chat}"))?;
            }
        }
        handles.schedule(self.account, &permissions);
        Ok(answer)
    }

    fn folders(&self, chat: Option<String>, reset: bool) -> io::Result<Value> {
        let mut handles = self.handles.lock().map_err(|_| denied())?;
        let place = format!("chat folders.{}", self.account);
        let opened = self.values.open_selected(&place, Some("permissions"))?;
        let lost = matches!(
            opened,
            Opened::KeyMissing
                | Opened::Ready {
                    unreadable: 1..,
                    ..
                }
        );
        if reset {
            if !lost {
                return Err(denied());
            }
            handles.clear(self.account, self.values)?;
            return Ok(Value::Null);
        }
        if !matches!(opened, Opened::Ready { unreadable: 0, .. }) {
            let attached = chat
                .map(|id| self.values.contains(&place, &format!("attached.{id}")))
                .transpose()?
                .unwrap_or(false);
            return Ok(
                json!({"blocked":if lost { "lostKey" } else { "noKeyStore" }, "attached":attached}),
            );
        }
        let p = Permissions::opened(self.values, &place, opened)?;
        if chat.as_ref().is_some_and(|id| p.journal.working(id)) {
            return Err(denied());
        }
        handles.schedule(self.account, &p);
        drop(handles);
        Ok(display(p.grants, chat.is_none()))
    }

    pub fn control(&self, action: Action) -> io::Result<Value> {
        match action {
            #[cfg(feature = "folder-move")]
            Action::Move {
                run,
                step,
                input,
                until,
                expected,
                approved,
            } => return self.move_files(&run, &step, input, until, expected, approved),
            #[cfg(feature = "folder-create")]
            Action::Create {
                run,
                step,
                input,
                until,
                approved,
            } => return self.create(&run, &step, input, until, approved),
            #[cfg(feature = "folder-create")]
            Action::Outcome { chat, run, step } => return self.outcome(&chat, &run, &step),
            #[cfg(feature = "folder-edit")]
            Action::Edit {
                run,
                step,
                input,
                until,
                approved,
            } => return self.edit(&run, &step, input, until, approved, || {}),
            #[cfg(feature = "folder-edit")]
            Action::Rewind {
                chat,
                id,
                phase,
                data,
            } => return self.rewind(&chat, &id, &phase, data),
            #[cfg(feature = "folder-edit")]
            Action::Recovery => return self.recovery(),
            #[cfg(feature = "folder-edit")]
            Action::Preview { chat, runs } => return self.preview(&chat, &runs),
            Action::Folders { chat } => return self.folders(chat, false),
            Action::StartOver => return self.folders(None, true),
            Action::List {
                run,
                folder,
                path,
                search,
                until,
            } => {
                let all = search.is_none()
                    && self.with(false, |_, p| {
                        Ok(p.runs.get(&run).is_some_and(|r| r.moving)
                            && p.grant(&run, folder, until)?.scope == Scope::Move)
                    })?;
                return self.read(&run, folder, until, |root, check| {
                    check()?;
                    Ok(json!(root.list(&path, search.as_deref(), all)?))
                });
            }
            _ => {}
        }
        let selected =
            |action: &Action, handles: &Handles, p: &Permissions| -> io::Result<Vec<Grant>> {
                match action {
                    Action::Allow { id, .. } => Ok(vec![handles
                        .chosen
                        .get(self.account)
                        .filter(|g| g.id == *id)
                        .ok_or_else(denied)?
                        .clone()]),
                    Action::Add { id, .. } => Ok(vec![p
                        .grants
                        .iter()
                        .find(|g| g.id == *id)
                        .ok_or_else(denied)?
                        .clone()]),
                    Action::Begin { chat, folders, .. } => Ok(p
                        .for_turn(chat, folders.as_deref())?
                        .into_iter()
                        .cloned()
                        .collect()),
                    _ => Ok(vec![]),
                }
            };
        let opened = if matches!(
            action,
            Action::Begin { .. } | Action::Allow { .. } | Action::Add { .. }
        ) {
            let grants = self.with(false, |h, p| selected(&action, h, p))?;
            bounded(move || {
                grants
                    .into_iter()
                    .map(|g| Ok((g.open()?, g)))
                    .collect::<io::Result<Vec<_>>>()
            })?
        } else {
            vec![]
        };
        // A decision on a waiting copy and another recovery attempt must not race.
        #[cfg(feature = "folder-edit")]
        let writer;
        #[cfg(feature = "folder-edit")]
        let _decision;
        #[cfg(feature = "folder-edit")]
        if let Action::DismissBackup { run, .. } = &action {
            writer = self.writer(run)?;
            _decision = writer.lock().map_err(|_| denied())?;
        }
        let save = !matches!(action, Action::Resume { .. } | Action::Dismiss { .. });
        self.with(save, |handles, p| {
            if !selected(&action, handles, p)?
                .iter()
                .eq(opened.iter().map(|(_, g)| g))
            {
                return Err(denied());
            }
            let begin = matches!(action, Action::Begin { .. });
            let result = p.action(handles, self.account, action)?;
            if begin {
                for (root, g) in opened {
                    handles.open.insert(g.id, Arc::new(root));
                }
            }
            Ok(result)
        })
    }

    pub fn read<T>(
        &self,
        run: &str,
        folder: usize,
        until: u64,
        read: impl FnOnce(&Root, &dyn Fn() -> io::Result<()>) -> io::Result<T>,
    ) -> io::Result<T> {
        let deadline = Instant::now() + WAIT;
        let (grant, token, held) = self.with(false, |handles, p| {
            let g = p.grant(run, folder, until)?;
            Ok((
                g.clone(),
                p.runs[run].token(),
                handles.open.get(&g.id).cloned(),
            ))
        })?;
        let check = || {
            self.with(false, |_, p| {
                let current = p.grant(run, folder, until)?;
                if Instant::now() >= deadline
                    || current.id != grant.id
                    || current.path != grant.path
                    || p.runs[run].token() != token
                {
                    return Err(denied());
                }
                Ok(())
            })
        };
        let root = match held {
            Some(root) => {
                root.check(&grant.path)?;
                root
            }
            None => Arc::new(grant.open()?),
        };
        check()?;
        let result = read(&root, &check)?;
        root.check(&grant.path)?;
        check()?;
        Ok(result)
    }
}
