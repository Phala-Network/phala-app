//! What a run has said so far: its events, the reply they add up to, and the
//! record that is stored. No clock, network or database, so the same events
//! always give the same reply (`fixtures/runs.json`).

use std::collections::VecDeque;

use serde::Serialize;
use serde_json::{Map, Value, json};
use uuid::Uuid;
use zeroize::Zeroize;

use crate::error::ErrorKind;
use crate::gateway::Usage;
use crate::store::{RECORD_CONTENT_LIMIT, RunKind};

const RECORD_VERSION: u64 = 1;
/// What a run may add to a reply, counted as it is stored: escaped JSON.
const TEXT_LIMIT: usize = 512 * 1024;
/// Less room than this is not worth a model call.
const LEAST_ROOM: usize = 64 * 1024;
/// What a search needs before the next call can write: its query, its sources and
/// the receipt of the call that asked for it.
const SEARCH_ROOM: usize = 128 * 1024;
/// Kept free in the record for the last receipts, the title and how the run ended.
const END_ROOM: usize = 160 * 1024;
/// More than any part's members besides its text.
const PART_COST: usize = 64;
/// A member of a map, with its hash and its place in the index. Maps are lists
/// here (`preserve_order`, which `aci-protocol` turns on): they begin with room
/// for four, and double.
pub const ENTRY: usize = size_of::<String>() + size_of::<Value>() + 16;
/// Earlier events are forgotten: a snapshot stands for them. Nothing but text
/// and reasoning is ever that old.
const EVENTS_KEPT: usize = 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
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
#[serde(rename_all = "snake_case")]
pub enum Found {
    Sources(Vec<Source>),
    Error(SearchError),
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Source {
    pub n: usize,
    pub url: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub published: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SearchError {
    /// The person's searches of today are used up.
    Limit,
    /// Nothing was left of the query.
    Empty,
    /// No usable answer from the provider.
    Unreachable,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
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
        #[serde(skip_serializing_if = "is_false")]
        shortened: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        usage: Option<Usage>,
    },
    /// The search is over, and the next call begins.
    Sources {
        #[serde(flatten)]
        found: Found,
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
        self.room = room.min(TEXT_LIMIT);
        Ok(content)
    }

    pub fn has_search_room(&self) -> bool {
        self.room >= SEARCH_ROOM
    }

    /// How many sources the reply has so far. Their numbers count on.
    pub fn sources(&self) -> usize {
        let found = self.parts.iter().filter_map(|part| part.get("sources"));
        found.filter_map(Value::as_array).map(Vec::len).sum()
    }

    /// The beginning of a text that has room, and whether that is all of it.
    pub fn fit(&self, mut text: String) -> (String, bool) {
        let mut room = self.room.saturating_sub(PART_COST);
        let end =
            text.char_indices()
                .find_map(|(at, char)| match room.checked_sub(escaped_len(char)) {
                    Some(left) => {
                        room = left;
                        None
                    }
                    None => Some(at),
                });
        if let Some(end) = end {
            text.truncate(end);
        }
        (text, end.is_none())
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
            Event::Sources { found } => {
                self.complete_search(found);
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
        let cost: usize = text.chars().map(escaped_len).sum();
        self.room = self.room.saturating_sub(cost);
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

    fn complete_search(&mut self, found: &Found) {
        let Value::Object(found) = json!(found) else {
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
                        Event::Sources { found } => weigh(&json!(found)),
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
        for part in &mut self.parts {
            for member in ["text", "query"] {
                if let Some(Value::String(text)) = part.get_mut(member) {
                    text.zeroize();
                }
            }
        }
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
        for outdated in ["truncated", "finishReason", "error", "verification"] {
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
        let run = json!({
            "id": self.run,
            "cursor": self.cursor() + usize::from(end.is_some()),
            "at": end.map_or(last, |(at, ..)| at),
            "state": if end.is_some() { "over" } else { "open" },
        });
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
    if let Event::Text { text } | Event::Reasoning { text } | Event::Search { query: text, .. } =
        event
    {
        text.zeroize();
    }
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

    /// Reads an event of the fixtures; the service itself never needs to.
    fn event(value: &Value) -> Event {
        let text = |name: &str| value[name].as_str().unwrap().to_owned();
        let usage = |value: &Value| serde_json::from_value(value["usage"].clone()).ok();
        match value["type"].as_str().unwrap() {
            "search" => Event::Search {
                query: text("query"),
                shortened: value["shortened"] == true,
                usage: usage(value),
            },
            "sources" => Event::Sources {
                found: match value["sources"].as_array() {
                    Some(sources) => Found::Sources(
                        sources
                            .iter()
                            .map(|source| Source {
                                n: source["n"].as_u64().unwrap() as usize,
                                url: source["url"].as_str().unwrap().into(),
                                title: source["title"].as_str().unwrap().into(),
                                published: source["published"].as_str().map(str::to_owned),
                            })
                            .collect(),
                    ),
                    None => Found::Error(SearchError::Unreachable),
                },
            },
            "text" => Event::Text { text: text("text") },
            "reasoning" => Event::Reasoning { text: text("text") },
            "finish" => Event::Finish {
                truncated: value["truncated"].as_bool().unwrap(),
                reason: value["reason"].as_str().map(str::to_owned),
            },
            "receipt" => Event::Receipt {
                receipt: value["receipt"].clone(),
            },
            "title" => Event::Title {
                title: text("title"),
            },
            "end" => Event::End {
                state: match value["state"].as_str().unwrap() {
                    "done" => EndState::Done,
                    "stopped" => EndState::Stopped,
                    "failed" => EndState::Failed,
                    other => panic!("no fixture ends as {other}"),
                },
                error: value["error"]["kind"]
                    .as_str()
                    .map(|kind| ErrorKind::from_name(kind.into()).into()),
                revision: value["revision"].as_i64(),
                usage: usage(value),
            },
            other => panic!("unknown event {other}"),
        }
    }

    #[test]
    fn the_fixture_runs_give_their_follow_answers_and_records() {
        let runs: Vec<Value> = serde_json::from_str(include_str!("../fixtures/runs.json")).unwrap();
        for run in runs {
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
                let at = item["at"].as_i64().unwrap();
                let event = event(&item["event"]);
                if let Event::Search {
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
        // Small maps cost far more than their JSON.
        let mut log = ReplyLog::new(Uuid::nil(), 0, String::new(), None);
        log.continue_parts(vec![json!({ "": 0 }); 1000]);
        assert!(log.weight() > 500_000);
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
