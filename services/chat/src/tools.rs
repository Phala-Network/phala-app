//! What a model may do in a run besides writing. It asks for one step at a time,
//! the service carries it out, and the model is called again with the result.

use serde_json::{Value, json};

use crate::gateway::Call;
use crate::{search, workspace};

/// More than any server makes them. A model could write without end.
const ID_LENGTH: usize = 256;
const NAME_LENGTH: usize = 64;

/// The tools of a run. They come as a set, because not all go together: a page from
/// the web must not steer commands, and no query may carry a file out.
#[derive(Clone, Copy)]
pub enum Tools {
    /// The user lets the model search the web.
    Search,
    /// The user lets the model use their computer.
    Computer,
}

impl Tools {
    /// As the model is told of them.
    pub fn offer(self) -> Vec<Value> {
        match self {
            Self::Search => vec![search::tool()],
            Self::Computer => workspace::tools(),
        }
    }

    /// How often a run may use them.
    pub fn steps(self) -> usize {
        match self {
            Self::Search => search::SEARCHES,
            Self::Computer => workspace::STEPS,
        }
    }

    /// What a run with them holds more, besides its request.
    pub fn memory(self) -> usize {
        match self {
            Self::Search => search::SEARCH_BYTES,
            Self::Computer => workspace::COMPUTER_BYTES,
        }
    }

    /// More bytes than any use needs.
    fn arguments_length(self) -> usize {
        match self {
            Self::Search => 4096,
            Self::Computer => workspace::ARGUMENTS_LENGTH,
        }
    }
}

/// What a call of the model said that ended with a wish to use a tool.
#[derive(Default)]
pub struct Wish {
    pub text: String,
    pub reasoning: String,
    pub id: String,
    /// The tool, as the model named it.
    pub name: String,
    /// JSON, as the model wrote it. Empty if the call had no room.
    pub arguments: String,
    /// A piece had no room.
    cut: bool,
}

impl Wish {
    /// Adds a piece of the call. Once one has no room the call is no good, whatever
    /// follows: a later piece could make valid JSON of what is left.
    pub fn add(&mut self, tools: Tools, call: &Call) {
        for (all, piece, most) in [
            (&mut self.id, &call.id, ID_LENGTH),
            (&mut self.name, &call.name, NAME_LENGTH),
            (
                &mut self.arguments,
                &call.arguments,
                tools.arguments_length(),
            ),
        ] {
            self.cut |= all.len() + piece.len() > most;
            if !self.cut {
                *all += piece;
            }
        }
        if self.cut {
            self.arguments.clear();
        }
    }

    /// What a finished step adds to the messages: the call of this tool, with the
    /// arguments that were used, and its result.
    pub fn answered(self, tool: &str, arguments: &Value, result: String) -> [Value; 2] {
        let mut asked = json!({
            "role": "assistant",
            "content": self.text,
            "tool_calls": [{
                "id": self.id,
                "type": "function",
                "function": { "name": tool, "arguments": arguments.to_string() },
            }],
        });
        // Models that reason between calls go on from it.
        if !self.reasoning.is_empty() {
            asked["reasoning_content"] = self.reasoning.into();
        }
        [
            asked,
            json!({ "role": "tool", "tool_call_id": self.id, "content": result }),
        ]
    }
}
