//! What a model may do in a run besides writing. It asks for one step at a time,
//! the service carries it out, and the model is called again with the result.

use serde_json::{Value, json};

use crate::gateway::Call;
use crate::{search, workspace};

/// More than any server makes them. A model could write without end.
const ID_LENGTH: usize = 256;
const NAME_LENGTH: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tool {
    /// The user lets the model search the web.
    Search,
    /// It may use the user's computer. Older clients do not know the step that edits a
    /// file.
    Computer { edits: bool },
}

/// The tools of a run. A page from the web must not steer commands, and no query may
/// carry a file out. So of web search and the computer a run has the one that the
/// model uses first.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Tools {
    first: Tool,
    second: Option<Tool>,
}

/// What the model is told of both, if it has both.
const EITHER: &str = " In one reply you can use either the web search or the computer: the \
    first that you use takes the other away.";

impl Tool {
    fn offer(self) -> Vec<Value> {
        match self {
            Self::Search => vec![search::tool()],
            Self::Computer { edits } => workspace::tools(edits),
        }
    }

    fn steps(self) -> usize {
        match self {
            Self::Search => search::SEARCHES,
            Self::Computer { .. } => workspace::STEPS,
        }
    }

    fn memory(self) -> usize {
        match self {
            Self::Search => search::SEARCH_BYTES,
            // Most runs never use it. It is taken at the first step.
            Self::Computer { .. } => 0,
        }
    }

    fn arguments_length(self) -> usize {
        match self {
            Self::Search => 4096,
            Self::Computer { .. } => workspace::ARGUMENTS_LENGTH,
        }
    }
}

impl Tools {
    pub fn new(search: bool, computer: Option<Tool>) -> Option<Self> {
        let search = search.then_some(Tool::Search);
        let first = search.or(computer)?;
        let second = search.and(computer);
        Some(Self { first, second })
    }

    pub fn all(self) -> impl Iterator<Item = Tool> {
        [Some(self.first), self.second].into_iter().flatten()
    }

    /// Which of them the model means. What it gets wrong is for the tool to say.
    pub fn named(self, name: &str) -> Tool {
        match self.second {
            Some(second) if name != search::NAME => second,
            _ => self.first,
        }
    }

    /// As the model is told of them.
    pub fn offer(self) -> Vec<Value> {
        let mut offer: Vec<Value> = self.all().flat_map(Tool::offer).collect();
        if self.second.is_some() {
            for tool in &mut offer {
                let about = &mut tool["function"]["description"];
                *about = [about.as_str().unwrap_or_default(), EITHER].concat().into();
            }
        }
        offer
    }

    /// How often a run may use them.
    pub fn steps(self) -> usize {
        self.most(Tool::steps)
    }

    /// What a run with them holds more from its start, besides its request.
    pub fn memory(self) -> usize {
        self.most(Tool::memory)
    }

    /// More bytes than any use needs.
    fn arguments_length(self) -> usize {
        self.most(Tool::arguments_length)
    }

    fn most(self, of: fn(Tool) -> usize) -> usize {
        self.all().map(of).max().unwrap_or_default()
    }
}

impl From<Tool> for Tools {
    fn from(tool: Tool) -> Self {
        Self {
            first: tool,
            second: None,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_is_used_first_takes_the_other_away() {
        let computer = Tool::Computer { edits: true };
        let tools = Tools::new(true, Some(computer)).unwrap();
        assert_eq!(tools.named("web_search"), Tool::Search);
        for name in ["run_command", "give_file", "no such tool"] {
            assert_eq!(tools.named(name), computer);
            assert_eq!(Tools::from(tools.named(name)).named("web_search"), computer);
        }
        let about = |tools: Tools| {
            let offer = tools.offer().into_iter();
            let about = offer.map(|tool| tool["function"]["description"].to_string());
            about.filter(|about| about.contains(EITHER)).count()
        };
        assert_eq!((about(tools), about(computer.into())), (5, 0));
        assert_eq!(Tools::new(false, None), None);
        assert_eq!(Tools::new(true, None), Some(Tool::Search.into()));
    }
}
