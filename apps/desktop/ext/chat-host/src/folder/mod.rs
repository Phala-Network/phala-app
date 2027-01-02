//! Desktop-only authority. The renderer gets local display labels and per-run
//! proofs. Only the native picker can introduce an ambient path.
mod access;
#[cfg(feature = "folder-create")]
mod create;
#[cfg(feature = "folder-create")]
mod destination;
#[cfg(feature = "folder-edit")]
mod edit;
mod files;
mod journal;
#[cfg(feature = "folder-move")]
mod moving;
#[cfg(feature = "folder-edit")]
mod rewind;
use access::{bounded, Store};
#[cfg(test)]
mod tests;

use std::{
    collections::HashMap,
    io,
    path::PathBuf,
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, SystemTime},
};

use chacha20poly1305::{aead::Generate, Key};
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{values::values, Opened, SealedValues};
use files::{Identity, Root};

fn denied() -> io::Error {
    io::ErrorKind::PermissionDenied.into()
}

#[derive(Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Scope {
    #[default]
    Read,
    Create,
    Change,
    Move,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Grant {
    #[serde(default)]
    scope: Scope,
    id: String,
    path: PathBuf,
    name: String,
    identity: Identity,
    chats: Vec<String>,
}

#[derive(Default, Serialize, Deserialize)]
struct Permissions {
    grants: Vec<Grant>,
    // A batch 2 reader requires "runs". Refuse downgrade even when no
    // snapshots remain, so it cannot strip the entry kind or grant scope.
    #[serde(rename = "sessions", alias = "runs")]
    runs: HashMap<String, Run>,
    #[serde(default)]
    journal: journal::Journal,
}

#[derive(Serialize, Deserialize)]
struct Run {
    chat: String,
    #[serde(default)]
    create: bool,
    #[serde(default)]
    edit: bool,
    #[serde(default)]
    moving: bool,
    grants: Vec<String>,
    key: [u8; 32],
    until: SystemTime,
    results: HashMap<String, Value>,
    #[serde(default)]
    versions: HashMap<String, String>,
}

impl Run {
    fn token(&self) -> String {
        hex::encode(Sha256::digest(self.key))
    }
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Action {
    Clear,
    StartOver,
    Folders {
        chat: Option<String>,
    },
    #[cfg(feature = "folder-create")]
    Upgrade {
        run: String,
        folder: usize,
        id: String,
        scope: Scope,
        until: u64,
    },
    Allow {
        #[serde(default)]
        scope: Scope,
        id: String,
        chat: String,
    },
    Dismiss {
        id: String,
    },
    Add {
        id: String,
        chat: String,
    },
    Gone {
        chats: Vec<String>,
    },
    Remove {
        id: String,
        chat: Option<String>,
    },
    Begin {
        chat: String,
        run: String,
        folders: Option<Vec<String>>,
        #[serde(default)]
        create: bool,
        #[serde(default)]
        edit: bool,
        #[serde(default)]
        moving: bool,
    },
    #[cfg(feature = "folder-move")]
    Move {
        run: String,
        step: String,
        input: Value,
        until: u64,
        expected: Option<String>,
        #[serde(default)]
        approved: bool,
    },
    #[cfg(feature = "folder-create")]
    Mode {
        chat: String,
        manual: Option<bool>,
    },
    #[cfg(feature = "folder-create")]
    Create {
        run: String,
        step: String,
        input: Value,
        until: u64,
        approved: bool,
    },
    #[cfg(feature = "folder-create")]
    Outcome {
        chat: String,
        run: String,
        step: String,
    },
    #[cfg(feature = "folder-edit")]
    Edit {
        run: String,
        step: String,
        input: Value,
        until: u64,
        approved: bool,
    },
    #[cfg(feature = "folder-edit")]
    Rewind {
        chat: String,
        id: String,
        phase: String,
        data: Option<Value>,
    },
    #[cfg(feature = "folder-edit")]
    Recovery,
    #[cfg(feature = "folder-edit")]
    DismissBackup {
        chat: String,
        run: String,
        step: String,
    },
    #[cfg(feature = "folder-edit")]
    Preview {
        chat: String,
        runs: Vec<Value>,
    },
    Resume {
        chat: String,
        run: String,
    },
    Remember {
        run: String,
        step: String,
        result: Value,
        version: Option<(String, String)>,
    },
    Finish {
        run: String,
    },
    List {
        run: String,
        folder: usize,
        path: String,
        search: Option<String>,
        until: u64,
    },
}

#[derive(Default)]
struct Handles {
    chosen: HashMap<String, Grant>,
    open: HashMap<String, Arc<Root>>,
    expiry: HashMap<String, SystemTime>,
    #[cfg(feature = "folder-create")]
    writing: HashMap<String, std::sync::Weak<Mutex<()>>>,
}

// Only permissions and their journal are serialized here. Never touch a picked drive under this lock.
static HANDLES: LazyLock<Mutex<Handles>> = LazyLock::new(Mutex::default);

impl Grant {
    fn picked(path: PathBuf) -> io::Result<Self> {
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(denied)?
            .to_owned();
        if path.to_str().is_none()
            || !path.is_absolute()
            || name.contains(['/', '\\'])
            || name.contains(char::is_control)
        {
            return Err(denied());
        }
        let root = Root::open(&path)?;
        let grant = Grant {
            scope: Scope::Read,
            id: Uuid::new_v4().to_string(),
            identity: root.id.clone(),
            path,
            name,
            chats: vec![],
        };
        Ok(grant)
    }

    fn open(&self) -> io::Result<Root> {
        let root = Root::open(&self.path)?;
        if root.id != self.identity {
            return Err(denied());
        }
        Ok(root)
    }
}

impl Handles {
    fn pick(&mut self, account: String, grant: Grant) -> Value {
        let display = json!({"id":grant.id,"name":grant.name,"path":grant.path});
        self.chosen.insert(account, grant);
        display
    }

    #[cfg(test)]
    fn choose(&mut self, account: String, path: PathBuf) -> io::Result<Value> {
        Ok(self.pick(account, Grant::picked(path)?))
    }
}

impl Permissions {
    fn load(values: &SealedValues, place: &str) -> io::Result<Self> {
        Self::opened(
            values,
            place,
            values.open_selected(place, Some("permissions"))?,
        )
    }

    fn opened(values: &SealedValues, place: &str, opened: Opened) -> io::Result<Self> {
        let Opened::Ready {
            mut items,
            unreadable: 0,
        } = opened
        else {
            return Err(denied());
        };
        items.retain(|(key, _)| !key.starts_with("attached."));
        let mut saved = match items.as_slice() {
            [] => Self::default(),
            [(key, text)] if key == "permissions" => {
                let mut data: Value = serde_json::from_str(text)?;
                // Batch 2 creations always journaled a staging name. Never
                // classify a legacy edit (bare UUID) as a creation.
                if data.get("runs").is_some() {
                    if let Some(entries) = data
                        .pointer_mut("/journal/entries")
                        .and_then(Value::as_array_mut)
                    {
                        for e in entries {
                            if e.get("change").is_some()
                                || !e["temporary"].as_str().is_some_and(|t| t.ends_with(".tmp"))
                            {
                                return Err(denied());
                            }
                            e["kind"] = json!("made");
                        }
                    }
                }
                serde_json::from_value(data)?
            }
            _ => return Err(denied()),
        };
        let before = saved.runs.len();
        saved.runs.retain(|_, r| r.until > SystemTime::now());
        let expired = saved.runs.len() != before;
        let expired = saved.journal.prune(SystemTime::now()) || expired;
        if expired {
            saved.save(values, place)?;
        }
        Ok(saved)
    }

    fn save(&self, values: &SealedValues, place: &str) -> io::Result<()> {
        values.set(place, "permissions", &serde_json::to_string(self)?)?;
        self.cleanup(values, place)
    }

    fn cleanup(&self, values: &SealedValues, place: &str) -> io::Result<()> {
        let markers = self
            .grants
            .iter()
            .flat_map(|g| &g.chats)
            .map(|id| format!("attached.{id}"));
        let copies = self
            .journal
            .entries
            .iter()
            .filter(|e| e.size > 0)
            .flat_map(|e| e.keys());
        values.discard_unreferenced(
            place,
            std::iter::once("permissions".into())
                .chain(markers)
                .chain(copies),
        )
    }

    fn selected(&self, chat: &str) -> Vec<&Grant> {
        self.grants
            .iter()
            .filter(|g| g.chats.iter().any(|c| c == chat))
            .collect()
    }

    /// Preserve the selection and order at Send even when a queued question
    /// starts after the user attached more folders.
    fn for_turn(&self, chat: &str, folders: Option<&[String]>) -> io::Result<Vec<&Grant>> {
        let attached = self.selected(chat);
        let Some(ids) = folders else {
            return Ok(attached);
        };
        if ids.is_empty() || ids.len() > attached.len() {
            return Err(denied());
        }
        let mut selected = Vec::with_capacity(ids.len());
        for (index, id) in ids.iter().enumerate() {
            if ids[..index].contains(id) {
                return Err(denied());
            }
            selected.push(
                attached
                    .iter()
                    .copied()
                    .find(|g| &g.id == id)
                    .ok_or_else(denied)?,
            );
        }
        Ok(selected)
    }

    fn grant(&self, run: &str, folder: usize, until: u64) -> io::Result<&Grant> {
        let run = self.runs.get(run).ok_or_else(denied)?;
        let id = run.grants.get(folder).ok_or_else(denied)?;
        if SystemTime::now() >= run.until
            || SystemTime::now() >= SystemTime::UNIX_EPOCH + Duration::from_millis(until)
        {
            return Err(denied());
        }
        self.selected(&run.chat)
            .into_iter()
            .find(|g| &g.id == id)
            .ok_or_else(denied)
    }

    fn action(
        &mut self,
        handles: &mut Handles,
        account: &str,
        action: Action,
    ) -> io::Result<Value> {
        match action {
            #[cfg(feature = "folder-edit")]
            Action::Edit { .. }
            | Action::Rewind { .. }
            | Action::Recovery
            | Action::Preview { .. } => return Err(denied()),
            #[cfg(feature = "folder-edit")]
            Action::DismissBackup { chat, run, step } => {
                let e = self
                    .journal
                    .entries
                    .iter_mut()
                    .find(|e| e.chat == chat && e.run == run && e.step == step && e.protected())
                    .ok_or_else(denied)?;
                e.result.get_or_insert_with(|| journal::unverified(&step));
                e.uncertain = false;
                e.undone = true;
                e.size = 0;
            }
            #[cfg(feature = "folder-move")]
            Action::Move { .. } => return Err(denied()),
            Action::Clear | Action::StartOver => return Err(denied()),
            Action::Folders { .. } | Action::List { .. } => return Err(denied()),
            Action::Dismiss { id } => {
                if handles.chosen.get(account).is_some_and(|g| g.id == id) {
                    handles.chosen.remove(account);
                }
            }
            #[cfg(feature = "folder-create")]
            Action::Upgrade {
                run,
                folder,
                id,
                scope,
                until,
            } => {
                if self.grant(&run, folder, until)?.id != id
                    || !self.runs[&run].create
                    || (scope >= Scope::Change && !self.runs[&run].edit)
                    || (scope == Scope::Move && !self.runs[&run].moving)
                {
                    return Err(denied());
                }
                let grant = self
                    .grants
                    .iter_mut()
                    .find(|g| g.id == id)
                    .ok_or_else(denied)?;
                grant.scope = grant.scope.max(scope);
            }
            Action::Allow { id, chat, scope } => {
                let mut grant = handles.chosen.remove(account).ok_or_else(denied)?;
                grant.scope = scope;
                if grant.id != id
                    || (scope >= Scope::Create && !cfg!(feature = "folder-create"))
                    || (scope >= Scope::Change && !cfg!(feature = "folder-edit"))
                    || (scope == Scope::Move && !cfg!(feature = "folder-move"))
                {
                    return Err(denied());
                }
                // A different directory at a known path needs a new permission.
                // Never transfer another chat or an existing run to its replacement.
                for old in &mut self.grants {
                    if old.path == grant.path && old.identity != grant.identity {
                        self.journal
                            .detach(&old.id, Some(&chat), &self.runs, Some(&old.path));
                        old.chats.retain(|c| c != &chat);
                        self.runs.retain(|_, r| !r.grants.contains(&old.id));
                    }
                }
                self.grants.retain(|old| {
                    old.path != grant.path
                        || old.identity == grant.identity
                        || !old.chats.is_empty()
                });
                let selected = self.selected(&chat);
                if selected.len() >= 8 && !selected.iter().any(|g| g.identity == grant.identity) {
                    return Err(denied());
                }
                if let Some(previous) = self
                    .grants
                    .iter_mut()
                    .find(|g| g.identity == grant.identity)
                {
                    // The same folder, picked again after it was moved or renamed.
                    previous.scope = scope;
                    previous.path = grant.path;
                    previous.name = grant.name;
                    if !previous.chats.contains(&chat) {
                        previous.chats.push(chat);
                    }
                } else {
                    grant.chats.push(chat);
                    self.grants.push(grant);
                }
            }
            Action::Add { id, chat } => {
                if self.selected(&chat).len() >= 8 {
                    return Err(denied());
                }
                let grant = self
                    .grants
                    .iter_mut()
                    .find(|g| g.id == id)
                    .ok_or_else(denied)?;
                if !grant.chats.contains(&chat) {
                    grant.chats.push(chat);
                }
            }
            Action::Gone { chats } => {
                self.journal.gone(&chats);
                self.runs.retain(|_, r| !chats.contains(&r.chat));
                for grant in &mut self.grants {
                    grant.chats.retain(|chat| !chats.contains(chat));
                }
            }
            Action::Remove { id, chat } => {
                self.journal.detach(
                    &id,
                    chat.as_deref(),
                    &self.runs,
                    self.grants.iter().find(|g| g.id == id).map(|g| &g.path),
                );
                self.runs.retain(|_, r| {
                    !r.grants.contains(&id) || chat.as_ref().is_some_and(|c| c != &r.chat)
                });
                if let Some(chat) = chat {
                    if let Some(grant) = self.grants.iter_mut().find(|g| g.id == id) {
                        grant.chats.retain(|c| c != &chat);
                    }
                } else {
                    handles.open.remove(&id);
                    self.grants.retain(|g| g.id != id);
                }
            }
            #[cfg(feature = "folder-create")]
            Action::Mode { chat, manual } => {
                return Ok(json!(self.journal.mode(chat, manual)));
            }
            #[cfg(feature = "folder-create")]
            Action::Create { .. } | Action::Outcome { .. } => return Err(denied()),
            Action::Begin {
                chat,
                run,
                folders,
                create,
                edit,
                moving,
            } => {
                if create && !cfg!(feature = "folder-create")
                    || moving && (!edit || !cfg!(feature = "folder-move"))
                    || edit && (!create || !cfg!(feature = "folder-edit"))
                    || self.journal.working(&chat)
                {
                    return Err(denied());
                }
                let selected = self.for_turn(&chat, folders.as_deref())?;
                if selected.is_empty() {
                    return Ok(Value::Null);
                }
                let names: Vec<_> = selected.iter().map(|g| g.name.clone()).collect();
                let grants: Vec<_> = selected.iter().map(|g| g.id.clone()).collect();
                let entry = self.runs.entry(run).or_insert_with(|| Run {
                    chat: chat.clone(),
                    create,
                    edit,
                    moving,
                    grants: grants.clone(),
                    key: Key::generate().into(),
                    until: SystemTime::now() + Duration::from_secs(31 * 60),
                    results: HashMap::new(),
                    versions: HashMap::new(),
                });
                if entry.chat != chat
                    || entry.grants != grants
                    || entry.create != create
                    || entry.edit != edit
                    || entry.moving != moving
                {
                    return Err(denied());
                }
                return Ok(json!({"names":names,"token":entry.token()}));
            }
            Action::Resume { chat, run } => {
                let Some(run) = self.runs.get(&run).filter(|r| r.chat == chat) else {
                    return Ok(Value::Null);
                };
                return Ok(
                    json!({"token":run.token(),"create":run.create,"edit":run.edit,"moving":run.moving,"grants":run.grants,"results":run.results,"versions":run.versions, "expires":run.until.duration_since(SystemTime::UNIX_EPOCH).map_err(|_| denied())?.as_millis()}),
                );
            }
            Action::Remember {
                run,
                step,
                result,
                version,
            } => {
                #[cfg(feature = "folder-create")]
                let result = self.journal.decision(&run, &step, result)?;
                let run = self.runs.get_mut(&run).ok_or_else(denied)?;
                if let Some(saved) = run.results.get(&step) {
                    return Ok(saved.clone());
                }
                if result.to_string().len() > 34 * 1024
                    || run.results.len() >= 32
                    || version
                        .as_ref()
                        .is_some_and(|(key, digest)| key.len() > 2310 || digest.len() != 64)
                {
                    return Err(denied());
                }
                run.versions.extend(version);
                run.results.insert(step, result.clone());
                return Ok(result);
            }
            Action::Finish { run } => {
                self.runs.remove(&run);
            }
        }
        Ok(Value::Null)
    }
}

impl Handles {
    fn clear(&mut self, account: &str, values: &SealedValues) -> io::Result<()> {
        self.chosen.remove(account);
        self.open.clear();
        self.expiry.remove(account);
        values.clear(&format!("chat folders.{account}"))
    }

    // A quiet app must discard expired journals too. Reopening also prunes
    // anything that expired while the desktop was closed.
    fn schedule(&mut self, account: &str, permissions: &Permissions) {
        self.open
            .retain(|id, _| permissions.runs.values().any(|r| r.grants.contains(id)));
        let Some(at) = permissions
            .runs
            .values()
            .map(|r| r.until)
            .chain(permissions.journal.next_delivery_expiry())
            .min()
        else {
            self.expiry.remove(account);
            return;
        };
        if self.expiry.insert(account.to_owned(), at) == Some(at) {
            return;
        }
        let account = account.to_owned();
        drop(chat_channel::on_network(async move {
            tokio::time::sleep(at.duration_since(SystemTime::now()).unwrap_or_default()).await;
            let _ = tokio::task::spawn_blocking(move || {
                let mut handles = HANDLES.lock().map_err(|_| denied())?;
                if handles.expiry.get(&account) == Some(&at) {
                    handles.expiry.remove(&account);
                    let values = values().ok().flatten().ok_or_else(denied)?;
                    let saved = Permissions::load(values, &format!("chat folders.{account}"))?;
                    handles.schedule(&account, &saved);
                }
                Ok::<_, io::Error>(())
            })
            .await;
        }));
    }
}

pub(crate) fn clear_account(account: &str) -> io::Result<()> {
    let mut handles = HANDLES.lock().map_err(|_| denied())?;
    if let Some(values) = values().map_err(|_| denied())? {
        handles.clear(account, values)?;
    }
    Ok(())
}

async fn local<T: Send + 'static>(
    work: impl FnOnce() -> io::Result<T> + Send + 'static,
) -> Result<T, String> {
    crate::aside(work)
        .await
        .and_then(Result::ok)
        .ok_or_else(|| "Folder unavailable".into())
}

#[module]
pub struct ChatFolders;

#[module]
impl ChatFolders {
    pub async fn choose(account: String) -> Result<String, String> {
        local(move || {
            let Some(path) = rfd::FileDialog::new().pick_folder() else {
                return Ok("null".into());
            };
            let grant = bounded(move || Grant::picked(path))?;
            Ok(HANDLES
                .lock()
                .map_err(|_| denied())?
                .pick(account, grant)
                .to_string())
        })
        .await
    }

    pub async fn control(account: String, request: String) -> Result<String, String> {
        local(move || {
            let action = serde_json::from_str(&request)?;
            if matches!(action, Action::Clear) {
                clear_account(&account)?;
                return Ok("null".into());
            }
            if matches!(action, Action::Folders { .. }) && values().map_err(|_| denied())?.is_none()
            {
                return Ok(json!({"blocked":"noKeyStore","attached":false}).to_string());
            }
            #[cfg(feature = "folder-create")]
            if matches!(action, Action::Create { .. } | Action::Outcome { .. }) {
                return bounded(move || Ok(Store::new(&account)?.control(action)?.to_string()));
            }
            #[cfg(feature = "folder-edit")]
            if matches!(
                action,
                Action::Edit { .. }
                    | Action::Rewind { .. }
                    | Action::Recovery
                    | Action::Preview { .. }
            ) {
                return bounded(move || Ok(Store::new(&account)?.control(action)?.to_string()));
            }
            #[cfg(feature = "folder-move")]
            if matches!(action, Action::Move { .. }) {
                return bounded(move || Ok(Store::new(&account)?.control(action)?.to_string()));
            }
            if matches!(action, Action::List { .. }) {
                return bounded(move || Ok(Store::new(&account)?.control(action)?.to_string()));
            }
            Ok(Store::new(&account)?.control(action)?.to_string())
        })
        .await
    }

    pub async fn read(account: String, request: String) -> Result<Vec<u8>, String> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Read {
            run: String,
            folder: usize,
            path: String,
            until: u64,
        }
        local(move || {
            #[cfg(feature = "folder-create")]
            {
                #[derive(Deserialize)]
                #[serde(deny_unknown_fields)]
                struct Card {
                    chat: String,
                    run: String,
                    step: String,
                    #[cfg(feature = "folder-edit")]
                    #[serde(default)]
                    backup: bool,
                    #[cfg(feature = "folder-edit")]
                    #[serde(default)]
                    context: bool,
                }
                if let Ok(card) = serde_json::from_str::<Card>(&request) {
                    let Card {
                        chat, run, step, ..
                    } = card;
                    #[cfg(feature = "folder-edit")]
                    if card.backup || card.context {
                        return Store::new(&account)?.original(&chat, &run, &step, card.context);
                    }
                    return bounded(move || Store::new(&account)?.card(&chat, &run, &step));
                }
            }
            let Read {
                run,
                folder,
                path,
                until,
            } = serde_json::from_str(&request)?;
            bounded(move || {
                Store::new(&account)?.read(&run, folder, until, |root, check| {
                    root.read_checked(&path, check, || {})
                })
            })
        })
        .await
    }
}
