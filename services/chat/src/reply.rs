//! What a run has said so far: its events, the reply they add up to, and the
//! record that is stored. No clock, network or database, so the same events
//! always give the same reply (`fixtures/runs.json`).

use std::collections::VecDeque;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use uuid::Uuid;
use zeroize::Zeroize;

use crate::error::ErrorKind;
use crate::gateway::Usage;
use crate::store::{RECORD_CONTENT_LIMIT, RunKind};

const RECORD_VERSION: u64 = 1;
/// What a run may add to a reply, counted as it is stored: escaped JSON.
pub const TEXT_LIMIT: usize = 512 * 1024;
/// Less room than this is not worth a model call.
const LEAST_ROOM: usize = 64 * 1024;
/// What a step needs before the next call can write: what the model asked for, what
/// came of it, and the receipt of the call that asked.
const STEP_ROOM: usize = 128 * 1024;
/// The same for a research, whose pages are shorter but whose report is long.
const RESEARCH_ROOM: usize = 160 * 1024;
/// What a research may add to a reply: a full plan with long pages, and a report.
const RESEARCH_LIMIT: usize = 864 * 1024;
/// Kept free in the record for the last receipts, the title and how the run ended.
const END_ROOM: usize = 160 * 1024;
/// More than any part's members besides its text.
const PART_COST: usize = 64;
/// A member of a map, with its hash and its place in the index. Maps are lists
/// here (`preserve_order`, which `aci-protocol` turns on): they begin with room
/// for four, and double.
pub const ENTRY: usize = size_of::<String>() + size_of::<Value>() + 16;
/// Earlier events are forgotten: a snapshot stands for them. How the reply ended and
/// its title are never that old.
const EVENTS_KEPT: usize = 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(Deserialize))]
#[serde(rename_all = "snake_case")]
pub enum EndState {
    Done,
    Stopped,
    Failed,
    Interrupted,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ReplyError {
    pub kind: ErrorKind,
    pub message: &'static str,
}

impl From<ErrorKind> for ReplyError {
    fn from(kind: ErrorKind) -> Self {
        Self {
            kind,
            message: kind.message(),
        }
    }
}

/// What a search found.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(Deserialize))]
#[serde(rename_all = "snake_case")]
pub enum Found {
    Sources(Vec<Source>),
    Error(SearchError),
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(Deserialize))]
pub struct Source {
    pub n: usize,
    pub url: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub published: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(Deserialize))]
#[serde(rename_all = "snake_case")]
pub enum SearchError {
    /// The person's searches of today are used up.
    Limit,
    /// Nothing was left of the query.
    Empty,
    /// No usable answer from the provider.
    Unreachable,
}

/// Why a research ends before its plan does.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(Deserialize))]
#[serde(rename_all = "camelCase")]
pub enum Shortfall {
    /// The reply has no room for more.
    Room,
    Time,
    /// The person's steps of today are used up.
    Limit,
    /// The user wanted the report.
    User,
    /// The model noted nothing in a step.
    Empty,
}

/// A page that a research found, and may not have read.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(Deserialize))]
pub struct Hit {
    pub url: String,
    pub title: String,
}

/// What came of a page that the user linked.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(Deserialize))]
#[serde(rename_all = "snake_case")]
pub enum PageRead {
    Read(PageText),
    Error(PageError),
}

/// All that the model got to read of a page.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(Deserialize))]
pub struct PageText {
    /// Counts on with the sources of searches.
    pub n: usize,
    pub url: String,
    pub title: String,
    pub text: String,
    /// The page goes on.
    #[serde(default, skip_serializing_if = "is_false")]
    pub more: bool,
    /// A copy that the provider had, and not the page as it is now.
    #[serde(default, skip_serializing_if = "is_false")]
    pub stored: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(Deserialize))]
#[serde(rename_all = "camelCase")]
pub enum PageError {
    /// The model named no page that it was offered.
    NotLinked,
    /// The model named one that it had opened before.
    Again,
    /// The model has no room left for a page.
    NoRoom,
    /// The address is not one of the public web.
    Private,
    /// The person's searches of today are used up, and a page counts as one.
    Limit,
    /// Nobody could count it, so nothing left.
    Unavailable,
    SignIn,
    /// The site or the provider does not give it.
    Refused,
    NotFound,
    /// It has no text.
    Empty,
    TooLarge,
    /// No usable answer from the provider, or none from the site.
    Unreachable,
}

/// Why the service ended a command.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Killed {
    Time,
    Memory,
    Processes,
    /// It wrote too much.
    Output,
}

/// Why a step on the computer failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ToolError {
    /// The model's call was not understood.
    Invalid,
    /// The computer could not do it, and says why in the output.
    Refused,
    TooLarge,
    /// The vault has no room for the file.
    StorageFull,
    /// The run has given all files it may.
    Limit,
    /// Another run has the computer.
    Busy,
    /// No computer is free.
    NoneFree,
    /// The computer's saved files cannot be read, so it was not used.
    Files,
    /// The computer was deleted.
    Deleted,
    /// Nothing was done, because the service had a problem.
    Unavailable,
    /// The connection broke. Nobody knows whether the step was carried out.
    Lost,
}

/// A file from the computer, sealed as a blob of the chat.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(Deserialize))]
pub struct GivenFile {
    pub blob: Uuid,
    pub name: String,
    pub size: usize,
}

/// How a step on the computer went.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[cfg_attr(test, derive(Deserialize))]
pub struct ToolResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub killed: Option<Killed>,
    /// All that a command wrote, in bytes, if the reply has less of it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub length: Option<usize>,
    /// In how many places a file was changed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub places: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<GivenFile>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<ToolError>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(Deserialize))]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Event {
    Snapshot {
        parts: Vec<Value>,
        responses: Vec<Value>,
    },
    Text {
        text: String,
    },
    Reasoning {
        text: String,
    },
    /// The model asked for this search, and its call is over.
    Search {
        query: String,
        #[serde(default, skip_serializing_if = "is_false")]
        shortened: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        usage: Option<Usage>,
    },
    /// The search is over, and the next call begins.
    Sources {
        #[serde(flatten)]
        found: Found,
        /// What a search of a research found. None of it is a source until it is read.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        results: Vec<Hit>,
    },
    /// A research begins this step of its plan.
    Step {
        index: usize,
        title: String,
    },
    /// The step is over, and the next call begins. The notes have the model's own marks.
    Notes {
        text: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        usage: Option<Usage>,
    },
    /// No more is looked up, and the report comes next: how many steps of the plan have
    /// notes, and why not all.
    Outcome {
        done: usize,
        of: usize,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<Shortfall>,
    },
    /// What the user added while the research went on, now that it is taken up.
    Steer {
        text: String,
    },
    /// The model asked for this page, and its call is over.
    Page {
        /// Exactly what leaves, if it does.
        address: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        usage: Option<Usage>,
    },
    /// The page was read or not, and the next call begins.
    PageRead {
        #[serde(flatten)]
        result: PageRead,
    },
    /// The text so far rests on these words of page `n`.
    Passage {
        n: usize,
        /// Where they begin in the text, in UTF-16 units as clients count.
        start: usize,
        text: String,
    },
    /// The model is still writing the arguments. No input is available.
    DocumentWriting,
    /// The model asked for this step on the computer, and its call is over.
    Tool {
        call_id: String,
        name: String,
        input: Value,
        /// The reply has less than the whole input.
        #[serde(default, skip_serializing_if = "is_false")]
        shortened: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        usage: Option<Usage>,
    },
    /// Some of what the step writes.
    ToolOutput {
        text: String,
    },
    /// The step is over, and the next call begins.
    ToolResult {
        #[serde(flatten)]
        result: ToolResult,
    },
    /// What changed on the computer in this run could not be saved.
    Unsaved {
        reason: ErrorKind,
    },
    Finish {
        truncated: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    Receipt {
        receipt: Value,
    },
    Title {
        title: String,
    },
    End {
        state: EndState,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<ReplyError>,
        #[serde(skip_serializing_if = "Option::is_none")]
        revision: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        usage: Option<Usage>,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(Deserialize))]
pub struct RunEvent {
    pub cursor: usize,
    /// Unix milliseconds.
    pub at: i64,
    pub event: Event,
}

/// The reply record a run writes into.
#[derive(Debug)]
pub struct ReplyHead {
    pub kind: RunKind,
    pub record_id: Uuid,
    pub parent_id: Uuid,
    pub created_at: i64,
}

#[derive(Debug, thiserror::Error)]
#[error("the stored reply cannot be continued")]
pub struct BaseError;

#[derive(Debug, thiserror::Error)]
#[error("the reply has no room for more text")]
pub struct FullError;

/// What a follower that has read up to a cursor gets next.
#[derive(Debug, PartialEq)]
pub enum Step {
    Event(RunEvent),
    /// Nothing yet.
    Wait,
    /// It is too far behind. It has to open a new stream.
    Lost,
    /// The run is over and nothing is left to read.
    Over,
    /// The chat was deleted.
    Gone,
}

#[derive(Clone)]
pub struct ReplyLog {
    run: Uuid,
    started_at: i64,
    model: String,
    /// The stored value this run builds on: what it does not know stays in it.
    value: Map<String, Value>,
    earlier_responses: Vec<Value>,
    /// This run's calls of the model. The last one is under way, or was the last.
    responses: Vec<Value>,
    parts: Vec<Value>,
    events: VecDeque<RunEvent>,
    /// How many events came before those in `events`.
    forgotten: usize,
    /// The cursor of the last event that changed a part.
    written: usize,
    /// How many more bytes of JSON the record may take.
    room: usize,
    /// How many of them a run may add.
    most: usize,
    /// About what `value`, all responses and the parts hold in memory.
    weight: usize,
    gone: bool,
}

impl ReplyLog {
    pub fn new(run: Uuid, started_at: i64, model: String, head: Option<&ReplyHead>) -> Self {
        let value = match head {
            Some(head) => match json!({
                "role": match head.kind {
                    RunKind::Reply => "assistant",
                    RunKind::Compaction => "compaction",
                },
                "id": head.record_id,
                "parentId": head.parent_id,
                "createdAt": head.created_at,
            }) {
                Value::Object(value) => value,
                _ => unreachable!("the literal is an object"),
            },
            None => Map::new(),
        };
        let mut log = Self {
            run,
            started_at,
            model,
            weight: weigh_members(&value),
            value,
            earlier_responses: Vec::new(),
            responses: Vec::new(),
            parts: Vec::new(),
            events: VecDeque::new(),
            forgotten: 0,
            written: 0,
            room: TEXT_LIMIT,
            most: TEXT_LIMIT,
            gone: false,
        };
        log.begin_call();
        log
    }

    fn begin_call(&mut self) {
        let response = json!({ "runId": self.run, "model": self.model });
        self.weight += weigh(&response);
        self.responses.push(response);
    }

    /// Sets a member of the call that is under way. What it replaces makes room.
    fn set_response(&mut self, member: &str, value: Value) {
        if let Some(Value::Object(response)) = self.responses.last_mut() {
            if let Some(old) = response.remove(member) {
                self.weight -= ENTRY + member.len() + weigh(&old);
                self.room += room_of(&old);
            }
            self.weight += ENTRY + member.len() + weigh(&value);
            self.room = self.room.saturating_sub(room_of(&value));
            response.insert(member.into(), value);
        }
    }

    fn take_room(&mut self, value: &Value) {
        self.room = self.room.saturating_sub(room_of(value));
    }

    /// Goes on with the reply in this stored record.
    pub fn continue_record(&mut self, content: &[u8]) -> Result<(), BaseError> {
        let mut stored: Value = serde_json::from_slice(content).map_err(|_| BaseError)?;
        if stored["version"] != RECORD_VERSION || stored["value"]["role"] != "assistant" {
            return Err(BaseError);
        }
        let Value::Object(mut value) = stored["value"].take() else {
            return Err(BaseError);
        };
        for (member, into) in [
            ("parts", &mut self.parts),
            ("responses", &mut self.earlier_responses),
        ] {
            if let Some(Value::Array(items)) = value.remove(member) {
                *into = items;
            }
        }
        self.weight = weigh_all(&self.parts)
            + weigh_all(&self.earlier_responses)
            + weigh_all(&self.responses)
            + weigh_members(&value);
        self.value = value;
        Ok(())
    }

    /// Goes on with a reply that is not stored.
    pub fn continue_parts(&mut self, parts: Vec<Value>) {
        self.weight += weigh_all(&parts);
        self.parts = parts;
    }

    /// Makes sure that the record stays within its limit, whatever the model
    /// writes. Returns the record as the run begins.
    pub fn limit(&mut self) -> Result<Vec<u8>, FullError> {
        let content = self.record();
        let room = (RECORD_CONTENT_LIMIT - END_ROOM)
            .checked_sub(content.len())
            .filter(|room| *room >= LEAST_ROOM)
            .ok_or(FullError)?;
        self.room = room.min(self.most);
        Ok(content)
    }

    /// Gives a research the room that it needs. To be told before `limit`.
    pub fn allow_research(&mut self) {
        self.most = RESEARCH_LIMIT;
    }

    /// Whether a research may look something more up, and still write its notes and a
    /// report.
    pub fn has_research_room(&self) -> bool {
        self.room >= RESEARCH_ROOM
    }

    // Document text stays in this question, but must count against its memory budget.
    pub fn charge_document(&mut self, input: &Value, output: &str) {
        self.room = self
            .room
            .saturating_sub(room_of(input) + escaped_length(output));
    }

    pub fn has_step_room(&self) -> bool {
        self.room >= STEP_ROOM
    }

    /// How many sources the reply has so far. Their numbers count on.
    pub fn sources(&self) -> usize {
        let of = |part: &Value| match part["sources"].as_array() {
            Some(found) => found.len(),
            None => usize::from(part["read"].is_object()),
        };
        self.parts.iter().map(of).sum()
    }

    /// The beginning of a text that has room, and whether that is all of it.
    pub fn fit(&self, mut text: String) -> (String, bool) {
        let end = fitting(&text, self.room.saturating_sub(PART_COST));
        let whole = end == text.len();
        text.truncate(end);
        (text, whole)
    }

    pub fn push(&mut self, at: i64, event: Event) {
        if self.gone {
            return;
        }
        let previous = self.events.back().map_or(self.started_at, |event| event.at);
        let writes = match &event {
            Event::Text { text } => {
                self.append("text", text, None);
                true
            }
            Event::Reasoning { text } => {
                self.append("reasoning", text, Some(at - previous));
                true
            }
            Event::Search {
                query, shortened, ..
            } => {
                let mut part = json!({ "type": "search", "query": query });
                if *shortened {
                    part["shortened"] = true.into();
                }
                self.take_room(&part);
                self.weight += weigh(&part);
                self.parts.push(part);
                true
            }
            Event::Sources { found, results } => {
                self.complete(json!(found));
                if !results.is_empty() {
                    self.complete(json!({ "results": results }));
                }
                self.begin_call();
                true
            }
            Event::Step { index, title } => {
                self.add_part(json!({ "type": "step", "index": index, "title": title }));
                true
            }
            Event::Notes { text, .. } => {
                self.add_notes(text);
                self.begin_call();
                true
            }
            Event::Outcome { done, of, reason } => {
                let mut part = json!({ "type": "outcome", "done": done, "of": of });
                if let Some(reason) = reason {
                    part["reason"] = json!(reason);
                }
                self.add_part(part);
                true
            }
            Event::Steer { text } => {
                self.add_part(json!({ "type": "steer", "text": text }));
                true
            }
            Event::Page { address, .. } => {
                let part = json!({ "type": "page", "address": address });
                self.take_room(&part);
                self.weight += weigh(&part);
                self.parts.push(part);
                true
            }
            Event::PageRead { result } => {
                self.complete(json!(result));
                self.begin_call();
                true
            }
            Event::Passage { n, start, text } => {
                self.add_passage(*n, *start, text);
                true
            }
            Event::Tool {
                call_id,
                name,
                input,
                shortened,
                ..
            } => {
                let mut part = json!({
                    "type": "tool",
                    "callId": call_id,
                    "name": name,
                    "state": "input-available",
                    "input": input,
                });
                if *shortened {
                    part["shortened"] = true.into();
                }
                self.take_room(&part);
                self.weight += weigh(&part);
                self.parts.push(part);
                true
            }
            Event::ToolOutput { text } => {
                self.add_output(text);
                true
            }
            Event::ToolResult { result } => {
                self.complete_tool(result);
                self.begin_call();
                true
            }
            Event::Receipt { receipt } => {
                self.set_response("receipt", receipt.clone());
                false
            }
            _ => false,
        };
        let cursor = self.cursor() + 1;
        self.events.push_back(RunEvent { cursor, at, event });
        if writes {
            self.written = cursor;
        }
        if self.events.len() > EVENTS_KEPT
            && let Some(mut old) = self.events.pop_front()
        {
            wipe_event(&mut old.event);
            self.forgotten += 1;
        }
    }

    fn append(&mut self, kind: &str, text: &str, ms: Option<i64>) {
        self.room = self.room.saturating_sub(escaped_length(text));
        if let Some(Value::Object(part)) = self.parts.last_mut()
            && part.get("type").is_some_and(|last| last == kind)
            && let Some(Value::String(last)) = part.get_mut("text")
        {
            last.push_str(text);
            self.weight += text.len();
            if let Some(ms) = ms {
                let before = part.get("ms").and_then(Value::as_i64).unwrap_or(0);
                part.insert("ms".into(), (before + ms).into());
            }
            return;
        }
        let mut part = json!({ "type": kind, "text": text });
        if let Some(ms) = ms {
            part["ms"] = ms.into();
        }
        self.room = self.room.saturating_sub(PART_COST);
        self.weight += weigh(&part);
        self.parts.push(part);
    }

    /// Completes the last part, a search or a page.
    fn complete(&mut self, found: Value) {
        let Value::Object(found) = found else {
            unreachable!("a variant with a value is an object");
        };
        for (member, value) in found {
            self.take_room(&value);
            if let Some(Value::Object(part)) = self.parts.last_mut() {
                self.weight += ENTRY + member.len() + weigh(&value);
                part.insert(member, value);
            }
        }
    }

    fn add_part(&mut self, part: Value) {
        self.take_room(&part);
        self.weight += weigh(&part);
        self.parts.push(part);
    }

    /// Completes the last step. One without notes stays unfinished.
    fn add_notes(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        if let Some(part) = self.parts.iter_mut().rfind(|part| part["type"] == "step") {
            let before = weigh(part);
            part["notes"] = text.into();
            self.weight = self.weight + weigh(part) - before;
            self.room = self.room.saturating_sub(escaped_length(text) + PART_COST);
        }
    }

    /// A research that goes on writes its report anew. Takes what there is of it away, and
    /// tells whether any of it was written.
    pub fn drop_report(&mut self) -> bool {
        let mut written = false;
        while self.parts.last().is_some_and(|part| {
            ["text", "reasoning", "outcome"].contains(&part["type"].as_str().unwrap_or_default())
        }) {
            if let Some(mut part) = self.parts.pop() {
                written |= part["type"] == "text";
                self.weight -= weigh(&part);
                wipe_value(&mut part);
            }
        }
        written
    }

    pub fn parts(&self) -> &[Value] {
        &self.parts
    }

    fn add_passage(&mut self, n: usize, start: usize, text: &str) {
        let passage = json!({ "start": start, "text": text });
        let page = |part: &&mut Value| part["read"]["n"] == n;
        if let Some(part) = self.parts.iter_mut().rfind(page) {
            let before = weigh(part);
            match part["passages"].as_array_mut() {
                Some(passages) => passages.push(passage),
                None => part["passages"] = json!([passage]),
            }
            self.weight = self.weight + weigh(part) - before;
            self.room = self.room.saturating_sub(escaped_length(text) + PART_COST);
        }
    }

    fn add_output(&mut self, text: &str) {
        self.room = self.room.saturating_sub(escaped_length(text));
        self.change_tool(|part| match part["output"]["text"].as_str() {
            Some(before) => part["output"]["text"] = [before, text].concat().into(),
            None => part["output"] = json!({ "text": text }),
        });
    }

    fn complete_tool(&mut self, result: &ToolResult) {
        let Value::Object(mut members) = json!(result) else {
            unreachable!("a struct is an object");
        };
        self.room = self.room.saturating_sub(room_of(&json!(members)));
        let error = members.remove("error");
        self.change_tool(|part| {
            if !part["output"].is_object() {
                part["output"] = json!({});
            }
            for (member, value) in members {
                part["output"][member] = value;
            }
            part["state"] = match error {
                Some(error) => {
                    part["error"] = error;
                    "output-error".into()
                }
                None => "output-available".into(),
            };
        });
    }

    /// Changes the last part, which is of a tool.
    fn change_tool(&mut self, change: impl FnOnce(&mut Value)) {
        if let Some(part) = self.parts.last_mut() {
            let before = weigh(part);
            change(part);
            self.weight = self.weight + weigh(part) - before;
        }
    }

    /// What the call under way has used so far.
    pub fn set_usage(&mut self, usage: Usage) {
        self.set_response("usage", json!(usage));
    }

    pub fn usage(&self) -> Option<Usage> {
        serde_json::from_value(self.responses.last()?.get("usage")?.clone()).ok()
    }

    /// About how much memory the log holds.
    pub fn weight(&self) -> usize {
        let events: usize = self
            .events
            .iter()
            .map(|event| {
                size_of::<RunEvent>()
                    + match &event.event {
                        Event::Text { text } | Event::Reasoning { text } => text.len(),
                        Event::Receipt { receipt } => weigh(receipt),
                        Event::Title { title } => title.len(),
                        Event::Finish { reason, .. } => reason.as_ref().map_or(0, String::len),
                        Event::Search { query, .. } => query.len(),
                        Event::Sources { found, results } => {
                            weigh(&json!(found)) + weigh(&json!(results))
                        }
                        Event::Step { title: text, .. }
                        | Event::Notes { text, .. }
                        | Event::Steer { text } => text.len(),
                        Event::Page { address, .. } => address.len(),
                        Event::PageRead { result } => weigh(&json!(result)),
                        Event::Passage { text, .. } => text.len(),
                        Event::Tool {
                            call_id,
                            name,
                            input,
                            ..
                        } => call_id.len() + name.len() + weigh(input),
                        Event::ToolOutput { text } => text.len(),
                        Event::ToolResult { result } => {
                            result.file.as_ref().map_or(0, |file| file.name.len())
                        }
                        Event::DocumentWriting | Event::Unsaved { .. } | Event::Outcome { .. } => 0,
                        // Never kept.
                        Event::Snapshot { .. } | Event::End { .. } => 0,
                    }
            })
            .sum();
        size_of::<Self>() + self.model.len() + self.weight + events
    }

    pub fn cursor(&self) -> usize {
        self.forgotten + self.events.len()
    }

    pub fn ended(&self) -> bool {
        self.gone
            || matches!(
                self.events.back(),
                Some(RunEvent {
                    event: Event::End { .. },
                    ..
                })
            )
    }

    /// Whether the chat was deleted.
    pub fn gone(&self) -> bool {
        self.gone
    }

    /// The chat was deleted: nothing of it is left here, or comes back.
    pub fn wipe(&mut self) {
        self.gone = true;
        self.parts.iter_mut().for_each(wipe_value);
        for event in &mut self.events {
            wipe_event(&mut event.event);
        }
        self.parts = Vec::new();
        self.events = VecDeque::new();
        self.earlier_responses = Vec::new();
        self.responses = Vec::new();
        self.value = Map::new();
        self.weight = 0;
    }

    /// The first events of a stream for a client that knows those before this
    /// cursor.
    pub fn open(&self, after: usize) -> Vec<RunEvent> {
        if self.gone {
            return Vec::new();
        }
        let missed = self.written.saturating_sub(after);
        let mut from = after;
        let mut events = Vec::new();
        if missed >= 2 || (after == 0 && missed == 1) {
            events.push(RunEvent {
                cursor: self.written,
                at: self
                    .event(self.written)
                    .map_or(self.started_at, |event| event.at),
                event: Event::Snapshot {
                    parts: self.parts.clone(),
                    responses: self.responses.clone(),
                },
            });
            from = self.written;
        }
        let known = from.saturating_sub(self.forgotten);
        events.extend(self.events.iter().skip(known).cloned());
        events
    }

    fn event(&self, cursor: usize) -> Option<&RunEvent> {
        self.events.get(cursor.checked_sub(self.forgotten + 1)?)
    }

    pub fn next(&self, after: usize) -> Step {
        if self.gone {
            Step::Gone
        } else if after < self.forgotten {
            Step::Lost
        } else if let Some(event) = self.event(after + 1) {
            Step::Event(event.clone())
        } else if self.ended() {
            Step::Over
        } else {
            Step::Wait
        }
    }

    /// The content of the reply record as of now.
    pub fn record(&self) -> Vec<u8> {
        self.record_after(None)
    }

    /// The content of the reply record once this last event has happened.
    pub fn final_record(&self, at: i64, state: EndState, error: Option<&ReplyError>) -> Vec<u8> {
        self.record_after(Some((at, state, error)))
    }

    fn record_after(&self, end: Option<(i64, EndState, Option<&ReplyError>)>) -> Vec<u8> {
        let mut value = self.value.clone();
        for outdated in [
            "truncated",
            "finishReason",
            "error",
            "verification",
            "unsavedFiles",
        ] {
            value.remove(outdated);
        }
        let mut finished = false;
        for event in &self.events {
            match &event.event {
                Event::Finish { truncated, reason } => {
                    finished = true;
                    if *truncated {
                        value.insert("truncated".into(), true.into());
                    }
                    if let Some(reason) = reason {
                        value.insert("finishReason".into(), reason.as_str().into());
                    }
                }
                Event::Title { title } => {
                    value.insert("title".into(), title.as_str().into());
                }
                Event::Unsaved { reason } => {
                    value.insert("unsavedFiles".into(), json!(reason));
                }
                _ => {}
            }
        }
        let responses = [&self.earlier_responses[..], &self.responses].concat();
        let status = match end {
            _ if finished => "done",
            None => "streaming",
            Some((_, EndState::Done, _)) => "done",
            Some((_, EndState::Stopped, _)) => "stopped",
            Some((_, EndState::Failed, _)) => "error",
            Some((_, EndState::Interrupted, _)) => "interrupted",
        };
        if let Some((_, _, Some(error))) = end {
            value.insert("error".into(), json!(error));
        }
        let last = self.events.back().map_or(self.started_at, |event| event.at);
        let mut run = json!({
            "id": self.run,
            "cursor": self.cursor() + usize::from(end.is_some()),
            "at": end.map_or(last, |(at, ..)| at),
            "state": if end.is_some() { "over" } else { "open" },
        });
        // A device reopening the reply follows after this cursor.
        if end.is_none()
            && matches!(
                self.events.back().map(|item| &item.event),
                Some(Event::DocumentWriting)
            )
        {
            run["writingDocument"] = true.into();
        }
        value.insert("model".into(), self.model.as_str().into());
        value.insert("status".into(), status.into());
        value.insert("parts".into(), self.parts.clone().into());
        value.insert("responses".into(), responses.into());
        value.insert("run".into(), run);
        serde_json::to_vec(&json!({ "version": RECORD_VERSION, "value": value }))
            .expect("JSON values serialize")
    }
}

fn is_false(value: &bool) -> bool {
    !value
}

/// The text is wiped with the log. Copies made to send or store it are not.
impl Drop for ReplyLog {
    fn drop(&mut self) {
        self.wipe();
    }
}

/// What a value takes of a record.
fn room_of(value: &Value) -> usize {
    value.to_string().len() + PART_COST
}

fn wipe_event(event: &mut Event) {
    match event {
        Event::Text { text }
        | Event::Reasoning { text }
        | Event::Search { query: text, .. }
        | Event::Page { address: text, .. }
        | Event::PageRead {
            result: PageRead::Read(PageText { text, .. }),
        }
        | Event::Passage { text, .. }
        | Event::Step { title: text, .. }
        | Event::Notes { text, .. }
        | Event::Steer { text }
        | Event::ToolOutput { text } => text.zeroize(),
        Event::Tool { input, .. } => wipe_value(input),
        Event::ToolResult {
            result: ToolResult {
                file: Some(file), ..
            },
        } => file.name.zeroize(),
        _ => {}
    }
}

/// Wipes every text in a value. The caller has limited its depth.
fn wipe_value(value: &mut Value) {
    match value {
        Value::String(text) => text.zeroize(),
        Value::Array(items) => items.iter_mut().for_each(wipe_value),
        Value::Object(members) => members.values_mut().for_each(wipe_value),
        _ => {}
    }
}

/// How much of a text fits in so many bytes of a JSON string.
pub fn fitting(text: &str, mut room: usize) -> usize {
    let mut chars = text.char_indices();
    let end = chars.find_map(|(at, char)| match room.checked_sub(escaped_len(char)) {
        Some(left) => {
            room = left;
            None
        }
        None => Some(at),
    });
    end.unwrap_or(text.len())
}

/// How many bytes a text takes in a JSON string.
pub fn escaped_length(text: &str) -> usize {
    text.chars().map(escaped_len).sum()
}

/// How many bytes a character takes in a JSON string.
fn escaped_len(char: char) -> usize {
    match char {
        '"' | '\\' | '\n' | '\r' | '\t' | '\u{8}' | '\u{c}' => 2,
        '\0'..='\u{1f}' => 6,
        _ => char.len_utf8(),
    }
}

/// About how much memory a value holds. The caller has limited its depth.
fn weigh(value: &Value) -> usize {
    size_of::<Value>()
        + match value {
            Value::String(text) => text.len(),
            Value::Array(items) => weigh_all(items),
            Value::Object(members) => weigh_members(members),
            _ => 0,
        }
}

fn weigh_all(values: &[Value]) -> usize {
    values.iter().map(weigh).sum()
}

fn weigh_members(members: &Map<String, Value>) -> usize {
    let list = match members.len() {
        0 => 0,
        length => 2 * ENTRY * length.max(2),
    };
    let held = members
        .iter()
        .map(|(name, value)| name.len() + weigh(value) - size_of::<Value>());
    list + held.sum::<usize>()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usage_with_every_piece_takes_no_room_from_the_text() {
        let mut log = ReplyLog::new(Uuid::nil(), 0, "model".into(), None);
        let usage = |tokens| {
            let usage = json!({ "inputTokens": 9, "outputTokens": tokens });
            serde_json::from_value(usage).unwrap()
        };
        log.set_usage(usage(10_000));
        let before = (log.room, log.weight);
        for tokens in 10_000..60_000 {
            log.set_usage(usage(tokens));
        }
        assert_eq!((log.room, log.weight), before);
    }

    impl<'de> Deserialize<'de> for ReplyError {
        fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
            let error = Value::deserialize(deserializer)?;
            let kind = error["kind"].as_str().unwrap().to_owned();
            Ok(ErrorKind::from_name(kind).into())
        }
    }

    #[test]
    fn the_fixture_runs_give_their_follow_answers_and_records() {
        let runs = [
            include_str!("../fixtures/runs.json"),
            include_str!("../fixtures/computer-runs.json"),
            include_str!("../fixtures/page-runs.json"),
            include_str!("../fixtures/research-runs.json"),
        ];
        let runs = runs.map(|runs| serde_json::from_str::<Vec<Value>>(runs).unwrap());
        for run in runs.concat() {
            let name = &run["name"];
            let id = |value: &Value| value.as_str().unwrap().parse().unwrap();
            let expected = &run["record"]["value"];
            let head = ReplyHead {
                kind: RunKind::Reply,
                record_id: id(&expected["id"]),
                parent_id: id(&expected["parentId"]),
                created_at: expected["createdAt"].as_i64().unwrap(),
            };
            let mut log = ReplyLog::new(
                id(&run["run"]),
                run["startedAt"].as_i64().unwrap(),
                run["model"].as_str().unwrap().into(),
                Some(&head),
            );
            if !run["base"].is_null() {
                log.continue_record(run["base"].to_string().as_bytes())
                    .unwrap();
            }
            for item in run["events"].as_array().unwrap() {
                let RunEvent { at, event, .. } = serde_json::from_value(item.clone()).unwrap();
                if let Event::Search {
                    usage: Some(usage), ..
                }
                | Event::Page {
                    usage: Some(usage), ..
                }
                | Event::Notes {
                    usage: Some(usage), ..
                }
                | Event::Tool {
                    usage: Some(usage), ..
                }
                | Event::End {
                    usage: Some(usage), ..
                } = &event
                {
                    log.set_usage(*usage);
                }
                if let Event::End { state, error, .. } = &event {
                    let record: Value =
                        serde_json::from_slice(&log.final_record(at, *state, error.as_ref()))
                            .unwrap();
                    assert_eq!(record, run["record"], "{name}");
                }
                log.push(at, event);
            }
            for follow in run["follow"].as_array().unwrap() {
                let after = follow["after"].as_u64().unwrap() as usize;
                assert_eq!(
                    json!(log.open(after)),
                    follow["events"],
                    "{name} after {after}"
                );
            }
        }
    }

    fn text(text: &str) -> Event {
        Event::Text { text: text.into() }
    }

    #[test]
    fn whatever_the_model_writes_fits_the_record() {
        for piece in ["plain text ", "\u{1}", "\"\\\n", "🙂"] {
            let mut log = ReplyLog::new(Uuid::nil(), 0, "model".into(), None);
            let base = json!({ "type": "later", "kept": "x".repeat(700 * 1024) });
            log.continue_parts(vec![base]);
            log.limit().unwrap();
            loop {
                let (fitting, whole) = log.fit(piece.repeat(1000));
                log.push(1, text(&fitting));
                if !whole {
                    break;
                }
            }
            let length = log.record().len();
            assert!(length <= RECORD_CONTENT_LIMIT - END_ROOM, "{length}");
            assert!(length > RECORD_CONTENT_LIMIT - END_ROOM - 1000, "{length}");
        }
        let mut full = ReplyLog::new(Uuid::nil(), 0, "model".into(), None);
        full.continue_parts(vec![json!("x".repeat(900 * 1024))]);
        assert!(full.limit().is_err());
    }

    #[test]
    fn all_that_a_log_keeps_has_weight() {
        let weight = |model: usize, events: Vec<Event>| {
            let mut log = ReplyLog::new(Uuid::nil(), 0, "m".repeat(model), None);
            for event in events {
                log.push(1, event);
            }
            log.weight()
        };
        let long = || "x".repeat(1000);
        let finish = |reason| Event::Finish {
            truncated: false,
            reason,
        };
        let title = |title| Event::Title { title };
        assert_eq!(weight(1000, vec![]), weight(0, vec![]) + 2000);
        assert_eq!(
            weight(0, vec![finish(Some(long())), title(long())]),
            weight(0, vec![finish(None), title(String::new())]) + 2000
        );
        // Text is kept as an event and in its part.
        assert!(weight(0, vec![text(&long())]) >= weight(0, vec![]) + 2000);
        // So are a step's input and output.
        let step = |input: String, text| {
            let tool = Event::Tool {
                call_id: String::new(),
                name: String::new(),
                input: json!({ "command": input }),
                shortened: false,
                usage: None,
            };
            weight(0, vec![tool, Event::ToolOutput { text }])
        };
        let empty = step(String::new(), String::new());
        assert_eq!(step(long(), String::new()), empty + 2000);
        assert_eq!(step(String::new(), long()), empty + 2000);
        // Small maps cost far more than their JSON.
        let mut log = ReplyLog::new(Uuid::nil(), 0, String::new(), None);
        log.continue_parts(vec![json!({ "": 0 }); 1000]);
        assert!(log.weight() > 500_000);
    }

    #[test]
    fn nothing_of_a_step_is_left_in_what_is_wiped() {
        let mut input = json!({ "path": "a", "content": ["b", { "c": "d" }] });
        wipe_value(&mut input);
        assert_eq!(input, json!({ "path": "", "content": ["", { "c": "" }] }));
        let mut given = Event::ToolResult {
            result: ToolResult {
                file: Some(GivenFile {
                    blob: Uuid::nil(),
                    name: "a".into(),
                    size: 1,
                }),
                ..ToolResult::default()
            },
        };
        wipe_event(&mut given);
        assert!(!json!(given).to_string().contains("\"a\""));
    }

    #[test]
    fn reopening_a_document_in_progress_carries_only_the_status() {
        let mut log = ReplyLog::new(Uuid::nil(), 0, "model".into(), None);
        log.push(1, Event::DocumentWriting);
        let saved: Value = serde_json::from_slice(&log.record()).unwrap();
        assert_eq!(saved["value"]["run"]["writingDocument"], true);
        assert_eq!(saved["value"]["parts"], json!([]));
        let stopped: Value =
            serde_json::from_slice(&log.final_record(2, EndState::Stopped, None)).unwrap();
        assert!(stopped["value"]["run"].get("writingDocument").is_none());
    }

    #[test]
    fn old_events_give_way_to_the_snapshot() {
        let mut log = ReplyLog::new(Uuid::nil(), 0, "model".into(), None);
        for _ in 0..EVENTS_KEPT + 10 {
            log.push(1, text("a"));
        }
        assert_eq!(log.cursor(), EVENTS_KEPT + 10);
        assert_eq!(log.next(9), Step::Lost);
        assert!(matches!(log.next(10), Step::Event(event) if event.cursor == 11));
        assert_eq!(log.next(log.cursor()), Step::Wait);
        let opened = log.open(5);
        assert_eq!((opened.len(), opened[0].cursor), (1, log.cursor()));
        assert_eq!(log.open(log.cursor() - 1).len(), 1);
        log.wipe();
        log.push(1, text("late"));
        assert_eq!(log.next(10), Step::Gone);
        assert!(log.ended() && !String::from_utf8(log.record()).unwrap().contains("late"));
    }
}
