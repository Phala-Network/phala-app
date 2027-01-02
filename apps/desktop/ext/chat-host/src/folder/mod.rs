//! Desktop-only authority. The renderer gets local display labels and per-run
//! proofs. Only the native picker can introduce an ambient path.
mod files;
#[cfg(test)]
mod tests;

use std::{
    collections::HashMap,
    io,
    path::PathBuf,
    sync::{LazyLock, Mutex},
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

#[derive(Serialize, Deserialize)]
struct Grant {
    id: String,
    path: PathBuf,
    name: String,
    identity: Identity,
    chats: Vec<String>,
}

#[derive(Default, Serialize, Deserialize)]
struct Permissions {
    grants: Vec<Grant>,
    runs: HashMap<String, Run>,
}

#[derive(Serialize, Deserialize)]
struct Run {
    chat: String,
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
    Folders {
        chat: Option<String>,
    },
    Allow {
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
    Remove {
        id: String,
        chat: Option<String>,
    },
    Begin {
        chat: String,
        run: String,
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
    chosen: HashMap<String, (Grant, Root)>,
    open: HashMap<String, Root>,
    expiry: HashMap<String, SystemTime>,
}

// A single queue for all reads, even across windows and different names for one file.
static HANDLES: LazyLock<Mutex<Handles>> = LazyLock::new(Mutex::default);

impl Handles {
    fn choose(&mut self, account: String, path: PathBuf) -> io::Result<Value> {
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(denied)?
            .to_owned();
        if !path.is_absolute() || name.contains(['/', '\\']) || name.contains(char::is_control) {
            return Err(denied());
        }
        let root = Root::open(&path)?;
        let grant = Grant {
            id: Uuid::new_v4().to_string(),
            identity: root.id.clone(),
            path,
            name,
            chats: vec![],
        };
        let display = json!({"id":grant.id,"name":grant.name,"path":grant.path});
        self.chosen.insert(account, (grant, root));
        Ok(display)
    }

    fn root(&mut self, grant: &Grant) -> io::Result<&Root> {
        if !self.open.contains_key(&grant.id) {
            let root = Root::open(&grant.path)?;
            if root.id != grant.identity {
                return Err(denied());
            }
            self.open.insert(grant.id.clone(), root);
        }
        let root = &self.open[&grant.id];
        root.check(&grant.path)?;
        Ok(root)
    }
}

impl Permissions {
    fn load(values: &SealedValues, place: &str) -> io::Result<Self> {
        let Opened::Ready {
            items,
            unreadable: 0,
        } = values.open(place)?
        else {
            return Err(denied());
        };
        let mut saved = match items.as_slice() {
            [] => Self::default(),
            [(key, text)] if key == "permissions" => serde_json::from_str(text)?,
            _ => return Err(denied()),
        };
        let before = saved.runs.len();
        saved.runs.retain(|_, r| r.until > SystemTime::now());
        if saved.runs.len() != before {
            values.set(place, "permissions", &serde_json::to_string(&saved)?)?;
        }
        Ok(saved)
    }

    fn selected(&self, chat: &str) -> Vec<&Grant> {
        self.grants
            .iter()
            .filter(|g| g.chats.iter().any(|c| c == chat))
            .collect()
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
            Action::Clear => return Err(denied()),
            Action::Folders { chat } => {
                return Ok(Value::Array(
                    self.grants
                        .iter()
                        .map(|g| {
                            json!({
                                "id":g.id,"name":g.name,"path":g.path,"chats":g.chats,
                                "available":chat.is_none() && handles.root(g).is_ok()
                            })
                        })
                        .collect(),
                ))
            }
            Action::Dismiss { id } => {
                if handles.chosen.get(account).is_some_and(|(g, _)| g.id == id) {
                    handles.chosen.remove(account);
                }
            }
            Action::Allow { id, chat } => {
                let (mut grant, root) = handles.chosen.remove(account).ok_or_else(denied)?;
                if grant.id != id || self.selected(&chat).len() >= 8 {
                    return Err(denied());
                }
                root.check(&grant.path)?;
                if let Some(previous) = self
                    .grants
                    .iter_mut()
                    .find(|g| g.identity == grant.identity)
                {
                    // The same folder, picked again after it was moved or renamed.
                    previous.path = grant.path;
                    previous.name = grant.name;
                    handles.open.insert(previous.id.clone(), root);
                    if !previous.chats.contains(&chat) {
                        previous.chats.push(chat);
                    }
                } else {
                    grant.chats.push(chat);
                    handles.open.insert(id, root);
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
                handles.root(grant)?;
                if !grant.chats.contains(&chat) {
                    grant.chats.push(chat);
                }
            }
            Action::Remove { id, chat } => {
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
            Action::Begin { chat, run } => {
                let selected = self.selected(&chat);
                if selected.is_empty() {
                    return Ok(Value::Null);
                }
                for grant in &selected {
                    handles.root(grant)?;
                }
                let names: Vec<_> = selected.iter().map(|g| g.name.clone()).collect();
                let grants: Vec<_> = selected.iter().map(|g| g.id.clone()).collect();
                let entry = self.runs.entry(run).or_insert_with(|| Run {
                    chat: chat.clone(),
                    grants: grants.clone(),
                    key: Key::generate().into(),
                    until: SystemTime::now() + Duration::from_secs(31 * 60),
                    results: HashMap::new(),
                    versions: HashMap::new(),
                });
                if entry.chat != chat || entry.grants != grants {
                    return Err(denied());
                }
                return Ok(json!({"names":names,"token":entry.token()}));
            }
            Action::Resume { chat, run } => {
                let Some(run) = self.runs.get(&run).filter(|r| r.chat == chat) else {
                    return Ok(Value::Null);
                };
                return Ok(
                    json!({"token":run.token(),"grants":run.grants,"results":run.results,"versions":run.versions, "expires":run.until.duration_since(SystemTime::UNIX_EPOCH).map_err(|_| denied())?.as_millis()}),
                );
            }
            Action::Remember {
                run,
                step,
                result,
                version,
            } => {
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
            Action::List {
                run,
                folder,
                path,
                search,
                until,
            } => {
                let grant = self.grant(&run, folder, until)?;
                let root = handles.root(grant)?;
                let found = root.list(&path, search.as_deref())?;
                root.check(&grant.path)?;
                return Ok(json!(found));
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
        let Some(at) = permissions.runs.values().map(|r| r.until).min() else {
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

fn with_permissions<T>(
    account: String,
    work: impl FnOnce(&mut Handles, &mut Permissions) -> io::Result<T>,
    save: bool,
) -> io::Result<T> {
    let mut handles = HANDLES.lock().map_err(|_| denied())?;
    let values = values().ok().flatten().ok_or_else(denied)?;
    let place = format!("chat folders.{account}");
    let mut permissions = Permissions::load(values, &place)?;
    let answer = work(&mut handles, &mut permissions)?;
    if save {
        values.set(&place, "permissions", &serde_json::to_string(&permissions)?)?;
    }
    handles.schedule(&account, &permissions);
    Ok(answer)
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
            Ok(HANDLES
                .lock()
                .map_err(|_| denied())?
                .choose(account, path)?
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
            let save = !matches!(
                action,
                Action::Folders { .. }
                    | Action::Resume { .. }
                    | Action::List { .. }
                    | Action::Dismiss { .. }
            );
            let answer = with_permissions(
                account.clone(),
                |handles, permissions| permissions.action(handles, &account, action),
                save,
            )?;
            Ok(answer.to_string())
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
            let Read {
                run,
                folder,
                path,
                until,
            } = serde_json::from_str(&request)?;
            with_permissions(
                account,
                |handles, permissions| {
                    let grant = permissions.grant(&run, folder, until)?;
                    let root = handles.root(grant)?;
                    let bytes = root.read(&path, || {})?;
                    root.check(&grant.path)?;
                    Ok(bytes)
                },
                false,
            )
        })
        .await
    }
}
