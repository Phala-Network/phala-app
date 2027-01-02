//! What a client sends to start a run, checked before anything is built from it.
//! No request may have a member that the service does not know: it could change what
//! the client means, and an older service would do something else.

use std::borrow::Cow;

use serde::{Deserialize, Deserializer};
use serde_json::{Value, value::RawValue};
use time::OffsetDateTime;
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use crate::allowances::{Allowance, Rooms};
use crate::compaction;
use crate::error::{Error, ErrorKind, Result};
use crate::gateway::{Reasoning, ReplyRequest};
use crate::page::LINKS;
use crate::registry::Registry;
use crate::reply::ENTRY;
use crate::research::{self, Plan};
use crate::store::{RECORD_LIMIT, RUN_FILES, RunKind};
use crate::title;
use crate::tools::{Tool, Tools, Web};

const MESSAGES: usize = 10_000;
const MODEL_LENGTH: usize = 256;
/// Records a start may write. A client saves long ones before.
const RECORDS: usize = 32;
/// How deep JSON from a client may be nested. Every reader takes this much.
const DEPTH: usize = 64;
/// What the reply a run continues may hold in memory. A save copies it.
const BASE_BYTES: usize = 16 * 1024 * 1024;

/// The most that a run may ask for as its own limit.
pub const LIMIT_SECONDS: u64 = 60;
pub const LIMIT_BYTES: usize = 16 * 1024;

/// What ends a run on the side, whatever becomes of the client that started it.
#[derive(Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Limit {
    pub seconds: u64,
    /// Of all that the model writes, its reasoning included.
    pub bytes: usize,
    /// It ends when one that does not say so needs its place.
    #[serde(default)]
    pub yields: bool,
}

impl Limit {
    fn is_small(&self) -> bool {
        (1..=LIMIT_SECONDS).contains(&self.seconds) && (1..=LIMIT_BYTES).contains(&self.bytes)
    }
}

/// The messages and parts stay in the request's buffer.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RunStart<'a> {
    #[serde(default)]
    kind: RunKind,
    model: String,
    #[serde(borrow)]
    messages: &'a RawValue,
    #[serde(default)]
    title: bool,
    #[serde(default)]
    search: bool,
    /// The user lets the model read these pages, whose addresses they wrote.
    #[serde(default)]
    links: Vec<String>,
    /// A plan that the user has seen: the run works through it and writes a report.
    research: Option<Plan>,
    computer: Option<ComputerIn>,
    folder: Option<crate::folder::Start>,
    document: Option<crate::folder::Document>,
    reasoning: Option<Reasoning>,
    #[serde(borrow)]
    parts: Option<&'a RawValue>,
    limit: Option<Limit>,
    store: Option<StoreIn>,
}

/// The user's computer: a chat of its own, with the key that opens its files.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ComputerIn {
    pub chat_id: Uuid,
    pub key: SecretText,
    /// What the message brought, as the client stored it for this run. Absent from an
    /// older client, which does not know the step that edits a file either.
    pub files: Option<Vec<RunFile>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RunFile {
    pub id: Uuid,
    pub name: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StoreIn {
    pub chat_id: Uuid,
    pub chat_key: SecretText,
    pub new_chat: Option<ChatKeyIn>,
    /// Absent, the date stays as it is.
    #[serde(default, deserialize_with = "present")]
    pub delete_at: Option<Option<OffsetDateTime>>,
    /// Up to here the client has read the chat's changes. A compaction has to say.
    pub read_to: Option<i64>,
    pub reply: ReplyIn,
    #[serde(default)]
    pub records: Vec<RecordIn>,
}

fn present<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<OffsetDateTime>>, D::Error> {
    time::serde::rfc3339::option::deserialize(deserializer).map(Some)
}

/// Wiped when dropped.
#[derive(Deserialize)]
#[serde(transparent)]
pub struct SecretText(pub String);

impl Drop for SecretText {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChatKeyIn {
    #[serde(deserialize_with = "crate::routes::wrapped_key")]
    pub wrapped_key: Vec<u8>,
    pub key_version: i32,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReplyIn {
    pub record_id: Uuid,
    pub parent_id: Uuid,
    pub created_at: i64,
    #[serde(default)]
    pub base_revision: i64,
    #[serde(default)]
    pub append: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RecordIn {
    pub id: Uuid,
    pub revision: i64,
    #[serde(deserialize_with = "crate::routes::from_base64")]
    pub ciphertext: Vec<u8>,
}

impl RunFile {
    /// A name is one step of a path, and nothing else.
    fn is_valid(&self) -> bool {
        let Self { name, .. } = self;
        (1..=255).contains(&name.len())
            && ![".", ".."].contains(&name.as_str())
            && !name.contains(|char: char| char == '/' || char.is_control())
    }
}

impl RunStart<'_> {
    /// A compaction is always a record of its own, from a copy of the chat whose age
    /// is known.
    fn may_compact(&self) -> bool {
        let stored = |store: &StoreIn| {
            store.read_to.is_some() && store.reply.base_revision == 0 && !store.reply.append
        };
        !self.title
            && !self.search
            && self.links.is_empty()
            && self.research.is_none()
            && self.computer.is_none()
            && self.reasoning.is_none()
            && self.parts.is_none()
            && self.store.as_ref().is_none_or(stored)
    }

    /// Only a reply that is one call of the model and is not stored has a limit.
    fn may_be_limited(&self) -> bool {
        self.kind == RunKind::Reply
            && !self.title
            && !self.search
            && self.links.is_empty()
            && self.research.is_none()
            && self.computer.is_none()
            && self.parts.is_none()
            && self.store.is_none()
    }
}

/// What a start asks for, checked as far as that needs no database.
pub struct Prepared {
    pub kind: RunKind,
    pub model: String,
    pub request: ReplyRequest,
    pub title_prompt: Option<Zeroizing<String>>,
    pub tools: Option<Tools>,
    pub links: Vec<String>,
    pub research: Option<Plan>,
    pub computer: Option<ComputerIn>,
    pub folder: Option<crate::folder::Start>,
    /// The reply so far of a temporary chat.
    pub parts: Vec<Value>,
    pub limit: Option<Limit>,
    pub store: Option<StoreIn>,
}

pub fn prepare(
    body: &[u8],
    registry: &Registry,
    allowance: &Allowance,
    room: &mut Rooms,
) -> Result<Prepared> {
    #[derive(Deserialize)]
    struct Message<'a> {
        #[serde(borrow)]
        role: Cow<'a, str>,
        #[serde(borrow)]
        content: Option<&'a RawValue>,
    }
    let invalid = |_| Error::from(ErrorKind::InvalidRequest);
    let start: RunStart<'_> = serde_json::from_slice(body).map_err(invalid)?;
    if start.model.len() > MODEL_LENGTH {
        return Err(ErrorKind::InvalidRequest.into());
    }
    if start
        .store
        .as_ref()
        .is_some_and(|store| store.records.len() > RECORDS)
    {
        return Err(ErrorKind::TooLarge.into());
    }
    let compaction = start.kind == RunKind::Compaction;
    if compaction && !start.may_compact() {
        return Err(ErrorKind::InvalidRequest.into());
    }
    if start
        .limit
        .is_some_and(|limit| !limit.is_small() || !start.may_be_limited())
    {
        return Err(ErrorKind::InvalidRequest.into());
    }
    // It has its own searches, and its steps are saved in a chat.
    let may_research =
        !start.search && !start.title && start.computer.is_none() && start.store.is_some();
    if let Some(plan) = &start.research
        && !(may_research && plan.is_valid())
    {
        return Err(ErrorKind::InvalidRequest.into());
    }
    let links = start.research.is_none() && !start.links.is_empty();
    let web = Web::new(start.search, links);
    let computer = match (&start.computer, &start.store) {
        (None, _) => None,
        (Some(computer), Some(store)) if computer.chat_id != store.chat_id => {
            let files = computer.files.as_deref();
            if !files.unwrap_or_default().iter().all(RunFile::is_valid)
                || files.is_some_and(|files| files.len() > RUN_FILES)
            {
                return Err(ErrorKind::InvalidRequest.into());
            }
            let edits = files.is_some();
            Some(Tool::Computer { edits })
        }
        // Never for a temporary chat.
        _ => return Err(ErrorKind::InvalidRequest.into()),
    };
    let local = if let Some(folder) = &start.folder {
        if !folder.valid()
            || compaction
            || start.store.is_none()
            || start.research.is_some()
            || computer.is_some()
        {
            return Err(ErrorKind::InvalidRequest.into());
        }
        Some(Tool::Folder)
    } else {
        computer
    };
    let mut tools = Tools::new(web, local);
    let mut folder = start.folder;
    if let Some(document) = start.document {
        if compaction
            || start.store.is_none()
            || start.research.is_some()
            || folder.is_some()
            || !document.valid()
        {
            return Err(ErrorKind::InvalidRequest.into());
        }
        folder = Some(document.into());
        tools = Some(Tools::with_document(tools));
    }
    check_list(start.messages, MESSAGES)?;
    let messages: Vec<Message<'_>> = serde_json::from_str(start.messages.get()).map_err(invalid)?;
    if messages.is_empty() {
        return Err(ErrorKind::InvalidRequest.into());
    }
    // An address that the user did not write is never opened, whoever put it there: the
    // model, a page or a fault of the client.
    let written = |link: &String| {
        let mut users = messages.iter().filter(|message| message.role == "user");
        users.any(|message| {
            message
                .content
                .is_some_and(|text| text.get().contains(link))
        })
    };
    if start.links.len() > LINKS || !start.links.iter().all(written) {
        return Err(ErrorKind::InvalidRequest.into());
    }
    let title_prompt = start.title.then(|| {
        // The client appends the research instruction as a user message. The chat title
        // belongs to the person's first question, so ignore later control messages.
        let asked = messages.iter().find(|message| message.role == "user");
        title::prompt(asked.and_then(|message| message.content))
    });
    let mut parts = Vec::new();
    // A stored reply is continued from its record.
    if let (Some(input), None) = (start.parts, &start.store) {
        if input.get().len() > RECORD_LIMIT {
            return Err(ErrorKind::TooLarge.into());
        }
        check_list(input, RECORD_LIMIT)?;
        reserve_base(registry, allowance, room, input.get().as_bytes())?;
        parts = serde_json::from_str(input.get()).map_err(invalid)?;
        if !parts.iter().all(Value::is_object) {
            return Err(ErrorKind::InvalidRequest.into());
        }
    }
    if let Some(tools) = tools {
        room.grow(registry.room(allowance, tools.memory())?);
    }
    if start.research.is_some() {
        room.grow(registry.room(allowance, research::RESEARCH_BYTES)?);
    }
    let added = compaction.then(compaction::message);
    Ok(Prepared {
        request: ReplyRequest::new(&start.model, start.messages, added, start.reasoning),
        kind: start.kind,
        model: start.model,
        title_prompt,
        tools,
        links: start.links,
        research: start.research,
        computer: start.computer,
        folder,
        parts,
        limit: start.limit,
        store: start.store,
    })
}

/// Checks a list before anything is built from it. Its syntax is known to be
/// valid, but neither its length nor its depth is.
fn check_list(json: &RawValue, items: usize) -> Result<()> {
    let shape = Shape::of(json.get().as_bytes());
    if shape.depth > DEPTH {
        return Err(ErrorKind::InvalidRequest.into());
    }
    if shape.commas >= items {
        return Err(ErrorKind::TooLarge.into());
    }
    Ok(())
}

/// Takes the memory for a reply before it is built, and for the copy of a save.
pub fn reserve_base(
    registry: &Registry,
    allowance: &Allowance,
    room: &mut Rooms,
    json: &[u8],
) -> Result<()> {
    let bytes = Shape::of(json).bytes;
    if bytes > BASE_BYTES {
        return Err(ErrorKind::TooLarge.into());
    }
    room.grow(registry.room(allowance, 2 * bytes)?);
    Ok(())
}

/// What can be told of JSON without building it.
#[derive(Default)]
struct Shape {
    depth: usize,
    /// Of the outermost list.
    commas: usize,
    /// At most about this much memory holds it as values.
    bytes: usize,
}

impl Shape {
    fn of(json: &[u8]) -> Self {
        let mut shape = Self {
            bytes: json.len(),
            ..Self::default()
        };
        let (mut depth, mut quoted, mut escaped) = (0_usize, false, false);
        for byte in json {
            if quoted {
                match byte {
                    _ if escaped => escaped = false,
                    b'\\' => escaped = true,
                    b'"' => quoted = false,
                    _ => {}
                }
                continue;
            }
            match byte {
                b'"' => quoted = true,
                b'[' | b'{' => {
                    depth += 1;
                    shape.depth = shape.depth.max(depth);
                    shape.bytes += 4 * ENTRY;
                }
                b']' | b'}' => depth = depth.saturating_sub(1),
                b',' => {
                    shape.commas += usize::from(depth == 1);
                    shape.bytes += 2 * ENTRY;
                }
                _ => {}
            }
        }
        shape
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::reply::ReplyLog;

    #[test]
    fn memory_is_taken_before_a_reply_is_built() {
        const MIB: usize = 1024 * 1024;
        let registry = Registry::with_memory(8 * MIB);
        let allowance = Allowance::default();
        let kind = |parts: String| {
            let body = format!(r#"{{"model":"m","messages":[{{"role":"user"}}],"parts":{parts}}}"#);
            let mut room = registry.room(&allowance, 0).unwrap();
            let prepared = prepare(body.as_bytes(), &registry, &allowance, &mut room);
            let parts = prepared.map(|prepared| Value::Array(prepared.parts));
            let left = registry.room(&allowance, 8 * MIB).is_ok();
            (parts.map_err(|error| error.kind), left)
        };
        let small = |count: usize| format!("[{}{{}}]", r#"{"":0},"#.repeat(count));
        // More than the instance has now, and more than a reply may ever hold.
        assert_eq!(kind(small(10_000)).0, Err(ErrorKind::Service));
        assert_eq!(kind(small(50_000)).0, Err(ErrorKind::TooLarge));
        let (parts, left) = kind(small(1000));
        assert!(!left, "the memory is held");
        // What was taken covers what was built.
        let mut log = ReplyLog::new(Uuid::nil(), 0, String::new(), None);
        let empty = log.weight();
        let Ok(Value::Array(parts)) = parts else {
            panic!("the parts fit")
        };
        log.continue_parts(parts);
        assert!(log.weight() - empty <= Shape::of(small(1000).as_bytes()).bytes);
    }

    #[test]
    fn a_list_is_checked_before_it_is_built() {
        let check = |json: String| {
            let json = RawValue::from_string(json).unwrap();
            check_list(&json, 3).map_err(|error| error.kind)
        };
        let nested = |depth: usize| format!("{}{}", "[".repeat(depth), "]".repeat(depth));
        assert_eq!(check(nested(DEPTH)), Ok(()));
        assert_eq!(check(nested(DEPTH + 1)), Err(ErrorKind::InvalidRequest));
        assert_eq!(
            check(r#"["[[,,\\", "\",,", {"a":[1,2,3,4]}]"#.into()),
            Ok(())
        );
        assert_eq!(check("[1,2,3,4]".into()), Err(ErrorKind::TooLarge));
    }
}
