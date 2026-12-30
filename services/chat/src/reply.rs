//! What a run has said so far: its events, the reply they add up to, and the
//! record that is stored. No clock, network or database, so the same events
//! always give the same reply (`fixtures/runs.json`).

use serde::Serialize;
use serde_json::{Map, Value, json};
use uuid::Uuid;
use zeroize::Zeroize;

use crate::error::ErrorKind;
use crate::gateway::Usage;

const RECORD_VERSION: u64 = 1;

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

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Event {
    Snapshot {
        parts: Vec<Value>,
    },
    Text {
        text: String,
    },
    Reasoning {
        text: String,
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
    pub record_id: Uuid,
    pub parent_id: Uuid,
    pub created_at: i64,
}

#[derive(Debug, thiserror::Error)]
#[error("the stored reply cannot be continued")]
pub struct BaseError;

pub struct ReplyLog {
    run: Uuid,
    started_at: i64,
    model: String,
    /// The stored value this run builds on: what it does not know stays in it.
    value: Map<String, Value>,
    earlier_responses: Vec<Value>,
    parts: Vec<Value>,
    events: Vec<RunEvent>,
    /// The cursor of the last text or reasoning.
    written: usize,
    text_bytes: usize,
    usage: Option<Usage>,
}

impl ReplyLog {
    pub fn new(run: Uuid, started_at: i64, model: String, head: Option<&ReplyHead>) -> Self {
        let value = match head {
            Some(head) => match json!({
                "role": "assistant",
                "id": head.record_id,
                "parentId": head.parent_id,
                "createdAt": head.created_at,
            }) {
                Value::Object(value) => value,
                _ => unreachable!("the literal is an object"),
            },
            None => Map::new(),
        };
        Self {
            run,
            started_at,
            model,
            value,
            earlier_responses: Vec::new(),
            parts: Vec::new(),
            events: Vec::new(),
            written: 0,
            text_bytes: 0,
            usage: None,
        }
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
        self.value = value;
        Ok(())
    }

    /// Goes on with a reply that is not stored.
    pub fn continue_parts(&mut self, parts: Vec<Value>) {
        self.parts = parts;
    }

    pub fn push(&mut self, at: i64, event: Event) {
        let previous = self.events.last().map_or(self.started_at, |event| event.at);
        match &event {
            Event::Text { text } => self.append("text", text, None),
            Event::Reasoning { text } => self.append("reasoning", text, Some(at - previous)),
            _ => {}
        }
        self.events.push(RunEvent {
            cursor: self.events.len() + 1,
            at,
            event,
        });
        if matches!(
            self.events.last().map(|event| &event.event),
            Some(Event::Text { .. } | Event::Reasoning { .. })
        ) {
            self.written = self.events.len();
        }
    }

    fn append(&mut self, kind: &str, text: &str, ms: Option<i64>) {
        self.text_bytes += text.len();
        if let Some(Value::Object(part)) = self.parts.last_mut()
            && part.get("type").is_some_and(|last| last == kind)
            && let Some(Value::String(last)) = part.get_mut("text")
        {
            last.push_str(text);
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
        self.parts.push(part);
    }

    pub fn set_usage(&mut self, usage: Usage) {
        self.usage = Some(usage);
    }

    pub fn usage(&self) -> Option<Usage> {
        self.usage
    }

    /// Bytes of text and reasoning this run wrote.
    pub fn text_bytes(&self) -> usize {
        self.text_bytes
    }

    pub fn cursor(&self) -> usize {
        self.events.len()
    }

    pub fn ended(&self) -> bool {
        matches!(
            self.events.last(),
            Some(RunEvent {
                event: Event::End { .. },
                ..
            })
        )
    }

    /// The events after a cursor, as a client that knows those before it needs
    /// them. `opening` is true for the first ones of a stream.
    pub fn follow(&self, after: usize, opening: bool) -> Vec<RunEvent> {
        let mut from = after.min(self.events.len());
        let mut events = Vec::new();
        let missed = self.written.saturating_sub(after);
        if opening && (missed >= 2 || (after == 0 && missed == 1)) {
            events.push(RunEvent {
                cursor: self.written,
                at: self.events[self.written - 1].at,
                event: Event::Snapshot {
                    parts: self.parts.clone(),
                },
            });
            from = self.written;
        }
        events.extend_from_slice(&self.events[from..]);
        events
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
        let mut response = json!({ "runId": self.run, "model": self.model });
        if let Some(usage) = self.usage {
            response["usage"] = json!(usage);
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
                Event::Receipt { receipt } => response["receipt"] = receipt.clone(),
                Event::Title { title } => {
                    value.insert("title".into(), title.as_str().into());
                }
                _ => {}
            }
        }
        let mut responses = self.earlier_responses.clone();
        responses.push(response);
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
        let last = self.events.last().map_or(self.started_at, |event| event.at);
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

/// The text is wiped with the log. Copies made to send or store it are not.
impl Drop for ReplyLog {
    fn drop(&mut self) {
        for part in &mut self.parts {
            if let Some(Value::String(text)) = part.get_mut("text") {
                text.zeroize();
            }
        }
        for event in &mut self.events {
            if let Event::Text { text } | Event::Reasoning { text } = &mut event.event {
                text.zeroize();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Reads an event of the fixtures; the service itself never needs to.
    fn event(value: &Value) -> Event {
        let text = |name: &str| value[name].as_str().unwrap().to_owned();
        match value["type"].as_str().unwrap() {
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
                usage: value["usage"]["inputTokens"]
                    .as_u64()
                    .map(|input_tokens| Usage {
                        input_tokens,
                        output_tokens: value["usage"]["outputTokens"].as_u64().unwrap(),
                    }),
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
            if let Some(input_tokens) = run["usage"]["inputTokens"].as_u64() {
                log.set_usage(Usage {
                    input_tokens,
                    output_tokens: run["usage"]["outputTokens"].as_u64().unwrap(),
                });
            }
            for item in run["events"].as_array().unwrap() {
                let at = item["at"].as_i64().unwrap();
                let event = event(&item["event"]);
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
                    json!(log.follow(after, true)),
                    follow["events"],
                    "{name} after {after}"
                );
            }
        }
    }
}
