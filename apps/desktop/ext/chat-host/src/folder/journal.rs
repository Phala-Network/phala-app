//! A read-only build also has to forget previously granted access and
//! receipts. Only a build with the writer can use them to open a card.
use super::*;

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Journal {
    pub(super) manual: bool,
    pub(super) modes: HashMap<String, bool>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    late: Vec<Late>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub(super) rewinds: HashMap<String, Rewind>,
    pub(super) entries: Vec<Entry>,
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Rewind {
    pub id: String,
    pub phase: String,
    pub data: Value,
    pub remaining: Vec<String>,
    // Older records could have only the last step in flight.
    pub started: bool,
    #[serde(default)]
    pub writing: Vec<String>,
    #[serde(default)]
    pub paused: Vec<String>,
    pub pristine: bool,
    pub skipped: Vec<String>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Kind {
    Made,
    Changed,
    #[cfg(feature = "folder-move")]
    Moved {
        from: String,
        dirs: Vec<(String, Identity)>,
        armed: bool,
    },
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Entry {
    pub(super) at: SystemTime,
    pub(super) chat: String,
    pub(super) run: String,
    pub(super) step: String,
    pub(super) grant: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder: Option<PathBuf>,
    pub(super) path: String,
    pub(super) hash: String,
    pub(super) temporary: String,
    pub(super) identity: Option<Identity>,
    pub kind: Kind,
    #[cfg(feature = "folder-move")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stamp: Option<(u64, SystemTime)>,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub previous: String,
    #[serde(default)]
    pub(super) undone: bool,
    #[serde(default)]
    pub(super) uncertain: bool,
    pub(super) result: Option<Value>,
}

impl Entry {
    #[cfg(feature = "folder-create")]
    pub fn moved(&self) -> bool {
        #[cfg(feature = "folder-move")]
        return matches!(self.kind, Kind::Moved { .. });
        #[cfg(not(feature = "folder-move"))]
        false
    }

    #[cfg(feature = "folder-edit")]
    pub fn origin(&self) -> &str {
        #[cfg(feature = "folder-move")]
        if let Kind::Moved { from, .. } = &self.kind {
            return from;
        }
        &self.path
    }
    pub fn protected(&self) -> bool {
        self.kind == Kind::Changed && (self.result.is_none() || self.uncertain)
    }

    pub fn keys(&self) -> [String; 2] {
        ["before", "after"].map(|part| format!("copy.{}.{part}", self.temporary))
    }
}

// A revoked grant can no longer be used to verify an interrupted step.
// Retain only its reply, without the path, grant, identity, hash or content.
#[derive(Serialize, Deserialize)]
struct Late {
    chat: String,
    run: String,
    step: String,
    until: SystemTime,
    result: Value,
}

// Pick both ends when an interruption becomes uncertain. Never recompute
// the pair on dismissal, which would expose every intermediate version.
pub(super) fn offer(entries: &mut [Entry], interrupted: impl Fn(&Entry) -> bool) {
    let mut first: HashMap<_, &mut bool> = HashMap::new();
    for e in entries
        .iter_mut()
        .filter(|e| e.kind == Kind::Changed && !e.undone)
    {
        let key = (&e.chat, &e.grant, &e.identity);
        if interrupted(e) {
            e.uncertain = true;
            e.result.get_or_insert_with(|| unverified(&e.step));
            if let Some(original) = first.remove(&key) {
                *original = true;
            }
        } else if e.result.as_ref().is_some_and(|r| r["error"].is_null()) {
            first.entry(key).or_insert(&mut e.uncertain);
        }
    }
}

impl Rewind {
    pub fn writing(&self, key: &String) -> bool {
        self.writing.contains(key) || self.started && self.remaining.last() == Some(key)
    }
}

impl Journal {
    pub fn working(&self, chat: &str) -> bool {
        self.rewinds.get(chat).is_some_and(|r| r.phase != "paused")
    }

    #[cfg(feature = "folder-edit")]
    pub fn reserved(&self, id: &Option<Identity>, own: Option<&str>) -> bool {
        self.entries.iter().any(|e| {
            &e.identity == id
                && (e.uncertain
                    || e.result.is_none()
                    || self.rewinds.get(&e.chat).is_some_and(|r| {
                        (r.writing(&e.temporary)
                            || (r.phase == "paused" && r.remaining.contains(&e.temporary)))
                            && own != Some(&e.temporary)
                    }))
        })
    }

    pub fn next_delivery_expiry(&self) -> Option<SystemTime> {
        let mut latest = HashMap::new();
        for entry in &self.entries {
            if !self.rewinds.contains_key(&entry.chat) && !entry.protected() {
                latest.insert(&entry.chat, entry.at + Duration::from_secs(30 * 86400));
            }
        }
        self.late
            .iter()
            .map(|reply| reply.until)
            .chain(latest.into_values())
            .min()
    }

    // Rewind retains the entire chain for thirty days after its last step.
    pub fn prune(&mut self, now: SystemTime) -> bool {
        let before = self.entries.len() + self.late.len();
        self.late.retain(|reply| reply.until > now);
        let active: std::collections::HashSet<_> = self
            .entries
            .iter()
            .filter(|entry| {
                !entry.protected()
                    && now.duration_since(entry.at).unwrap_or_default()
                        < Duration::from_secs(30 * 86400)
            })
            .map(|entry| entry.chat.clone())
            .collect();
        self.entries.retain(|e| {
            e.protected() || active.contains(&e.chat) || self.rewinds.contains_key(&e.chat)
        });
        self.entries.len() + self.late.len() != before
    }

    fn stop_writing(&mut self, affected: impl Fn(&Entry) -> bool) {
        offer(&mut self.entries, |e| {
            affected(e)
                && (e.result.is_none()
                    || self
                        .rewinds
                        .get(&e.chat)
                        .is_some_and(|r| r.writing(&e.temporary)))
        });
    }

    pub fn detach(
        &mut self,
        id: &str,
        chat: Option<&str>,
        runs: &HashMap<String, Run>,
        folder: Option<&PathBuf>,
    ) {
        self.stop_writing(|e| e.grant == id && chat.is_none_or(|c| c == e.chat));
        let mut last = HashMap::new();
        self.entries.retain_mut(|e| {
            if e.grant != id || chat.is_some_and(|c| c != e.chat) {
                return true;
            }
            if let Some(r) = self.rewinds.get_mut(&e.chat) {
                if e.kind == Kind::Changed && r.writing(&e.temporary) {
                    r.started = false;
                    r.writing.retain(|id| id != &e.temporary);
                }
                if r.remaining.contains(&e.temporary) && !r.skipped.contains(&e.path) {
                    r.skipped.push(e.path.clone());
                }
            }
            if e.protected() {
                if let Some(folder) = folder {
                    e.folder = Some(folder.clone());
                }
                return true;
            }
            if e.result.is_none() || runs.contains_key(&e.run) {
                last.insert(
                    e.run.clone(),
                    Late {
                        chat: e.chat.clone(),
                        run: e.run.clone(),
                        step: e.step.clone(),
                        until: SystemTime::now() + Duration::from_secs(31 * 60),
                        result: e.result.clone().unwrap_or_else(|| unverified(&e.step)),
                    },
                );
            }
            false
        });
        self.late.extend(last.into_values());
    }

    pub fn gone(&mut self, chats: &[String]) {
        self.stop_writing(|e| chats.contains(&e.chat));
        self.entries
            .retain(|e| !chats.contains(&e.chat) || e.protected());
        self.rewinds.retain(|chat, _| !chats.contains(chat));
        self.modes.retain(|chat, _| !chats.contains(chat));
        self.late.retain(|reply| !chats.contains(&reply.chat));
    }

    #[cfg(feature = "folder-create")]
    pub fn late(&mut self, chat: &str, run: &str, step: &str) -> Option<&mut Value> {
        self.late
            .iter_mut()
            .find(|r| r.chat == chat && r.run == run && r.step == step)
            .map(|r| &mut r.result)
    }
}

pub(super) fn unverified(step: &str) -> Value {
    json!({"step":step,"error":"refused","text":"Could not verify the file. Check the folder before trying again."})
}
