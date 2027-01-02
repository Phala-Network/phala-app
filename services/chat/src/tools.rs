//! What a model may do in a run besides writing. It asks for one step at a time,
//! the service carries it out, and the model is called again with the result.

use serde_json::{Value, json};

use crate::gateway::Call;
use crate::page::{self, Links};
use crate::{search, workspace};

/// More than any server makes them. A model could write without end.
const ID_LENGTH: usize = 256;
const NAME_LENGTH: usize = 64;
/// Searches and pages of one run together, with those that came to nothing.
const LOOKUPS: usize = 10;
/// Leave room for discovery, twenty documents and follow-up reads.
const FOLDER_STEPS: usize = 32;

/// What a run may do. Searches and pages count as one, and go together.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tool {
    /// The user lets the model search the web, or read what they linked.
    Web(Web),
    /// It may use the user's computer. Older clients do not know the step that edits a
    /// file.
    Computer {
        edits: bool,
    },
    Folder,
    Document,
}

/// The tools of a run. A page from the web must not steer commands, and no query may
/// carry a file out. So of the web and the computer a run has the one that the model
/// uses first.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Tools {
    first: Tool,
    second: Option<Tool>,
    third: Option<Tool>,
}

/// What the model is told with the first tool, if it has both.
const EITHER: &str = " In one reply you can use either the web or the computer: the first \
     that you use takes the other away.";

/// How many searches and pages a run has left. They go together where the user turned
/// search on: a page may shape a query, but what it can bring about is that words leave
/// for the same provider that read it, filtered and shown as always.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Web {
    searches: u8,
    pages: u8,
}

/// What the model asks of the web.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Lookup {
    Search,
    Page,
}

impl Web {
    pub fn new(search: bool, links: bool) -> Option<Self> {
        (search || links).then_some(Self {
            searches: if search { search::SEARCHES } else { 0 },
            pages: if links { page::PAGES } else { 0 },
        })
    }

    pub fn available(self) -> Option<Self> {
        (self.searches > 0 || self.pages > 0).then_some(self)
    }

    /// Whether more pages can be read.
    pub fn has_page(self) -> bool {
        self.pages > 0
    }

    /// So many of each.
    pub fn of(searches: u8, pages: u8) -> Self {
        Self { searches, pages }
    }

    /// Which one a wish is for, and what is left then. What the model gets wrong is
    /// for that tool to say.
    pub fn take(self, name: &str) -> (Lookup, Self) {
        let Self { searches, pages } = self;
        if searches == 0 || (pages > 0 && name == page::NAME) {
            let pages = pages.saturating_sub(1);
            (Lookup::Page, Self { pages, ..self })
        } else {
            let searches = searches - 1;
            (Lookup::Search, Self { searches, ..self })
        }
    }

    fn offer(self, links: &Links) -> Vec<Value> {
        let search = (self.searches > 0).then(search::tool);
        let page = (self.pages > 0).then(|| links.tool());
        search.into_iter().chain(page).collect()
    }
}

impl Tool {
    fn offer(self, links: &Links) -> Vec<Value> {
        match self {
            Self::Folder | Self::Document => vec![], // Job adds the tools with the run's folder names.
            Self::Web(web) => web.offer(links),
            Self::Computer { edits } => workspace::tools(edits),
        }
    }

    fn has_step(self, taken: usize) -> bool {
        match self {
            // What opened nothing takes no page away, but a step.
            Self::Web(Web { searches, pages }) => (searches > 0 || pages > 0) && taken < LOOKUPS,
            Self::Folder | Self::Document => taken < FOLDER_STEPS,
            Self::Computer { .. } => taken < workspace::STEPS,
        }
    }

    fn memory(self) -> usize {
        match self {
            Self::Web(Web { searches, pages }) => {
                let of = |left, bytes| if left > 0 { bytes } else { 0 };
                of(searches, search::SEARCH_BYTES) + of(pages, page::PAGE_BYTES)
            }
            // Most runs never use it. It is taken at the first step.
            Self::Computer { .. } => 0,
            // The log charges every escaped argument and result to the same
            // reply limit. Reserve copies for the model and serialization.
            Self::Folder | Self::Document => 4 * crate::reply::TEXT_LIMIT,
        }
    }

    fn arguments_length(self) -> usize {
        match self {
            Self::Web(_) => 4096,
            Self::Folder => crate::folder::INPUT_BYTES,
            Self::Document => crate::folder::DOCUMENT_BYTES,
            Self::Computer { .. } => workspace::ARGUMENTS_LENGTH,
        }
    }
}

impl Tools {
    pub fn new(web: Option<Web>, computer: Option<Tool>) -> Option<Self> {
        let web = web.map(Tool::Web);
        let first = web.or(computer)?;
        let second = web.and(computer);
        Some(Self {
            first,
            second,
            third: None,
        })
    }

    pub fn with_document(tools: Option<Self>) -> Self {
        let mut all = tools
            .into_iter()
            .flat_map(Self::all)
            .chain([Tool::Document]);
        Self {
            first: all.next().expect("at least document"),
            second: all.next(),
            third: all.next(),
        }
    }

    /// What a reply that goes on has of them: what it used before took the other away for
    /// all of it, as what it says may come from there.
    pub fn after(self, parts: &[Value]) -> Option<Self> {
        let used = |kinds: &[&str]| {
            let mut all = parts.iter().filter_map(|part| part["type"].as_str());
            all.any(|kind| kinds.contains(&kind))
        };
        let web = used(&["search", "page"]);
        let computer = parts.iter().any(|part| {
            part["type"] == "tool"
                && !part["name"].as_str().is_some_and(|name| {
                    name.starts_with("folder_") || name.starts_with("document_")
                })
        });
        let mut left = self.all().filter(|tool| match tool {
            Tool::Folder => !computer,
            Tool::Document => true,
            Tool::Web(_) => !computer,
            Tool::Computer { .. } => !web,
        });
        let first = left.next()?;
        Some(Self {
            first,
            second: left.next(),
            third: left.next(),
        })
    }

    pub fn all(self) -> impl Iterator<Item = Tool> {
        [Some(self.first), self.second, self.third]
            .into_iter()
            .flatten()
    }

    /// Which of them the model means. What it gets wrong is for the tool to say.
    pub fn named(self, name: &str) -> Tool {
        if name.starts_with("document_") && self.all().any(|t| t == Tool::Document) {
            return Tool::Document;
        }
        if [search::NAME, page::NAME].contains(&name) {
            return self.first;
        }
        self.all()
            .find(|tool| !matches!(tool, Tool::Web(_)))
            .unwrap_or(self.first)
    }

    /// As the model is told of them.
    pub fn offer(self, links: &Links) -> Vec<Value> {
        let mut offer: Vec<Value> = self.all().flat_map(|tool| tool.offer(links)).collect();
        if matches!(self.second, Some(Tool::Computer { .. })) {
            let about = &mut offer[0]["function"]["description"];
            *about = [about.as_str().unwrap_or_default(), EITHER].concat().into();
        }
        offer
    }

    /// Folder calls never use a web lookup, and vice versa.
    pub fn remaining(self, other: usize, folder: usize) -> Option<Self> {
        let mut left = self.all().filter(|tool| {
            tool.has_step(if matches!(tool, Tool::Folder | Tool::Document) {
                folder
            } else {
                other
            })
        });
        Some(Self {
            first: left.next()?,
            second: left.next(),
            third: left.next(),
        })
    }

    /// Whether a run that took so many steps may take another one.
    pub fn has_step(self, taken: usize) -> bool {
        self.all().any(|tool| tool.has_step(taken))
    }

    /// What a run with them holds more from its start, besides its request.
    pub fn memory(self) -> usize {
        if self
            .all()
            .any(|tool| matches!(tool, Tool::Folder | Tool::Document))
        {
            return self.all().map(Tool::memory).sum();
        }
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
            third: None,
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
    fn a_run_has_as_many_searches_and_pages_as_it_may() {
        let used = |web: Option<Web>, names: &[&str]| {
            let mut web = web.unwrap();
            let used: Vec<_> = names
                .iter()
                .map_while(|name| {
                    Tool::Web(web).has_step(0).then(|| {
                        let (lookup, left) = web.take(name);
                        web = left;
                        lookup
                    })
                })
                .collect();
            (used, Tool::Web(web).has_step(0))
        };
        use Lookup::{Page, Search};
        let both = [&["read_page"; 4][..], &["web_search"; 4]].concat();
        // What is used up is not had once more under the name of the other.
        assert_eq!(
            used(Web::new(true, true), &both),
            (vec![Page, Page, Page, Search, Search, Search], false)
        );
        // Without search switched on, nothing that the model writes is one.
        assert_eq!(
            used(Web::new(false, true), &["web_search", "read_page"]),
            (vec![Page, Page], true)
        );
        assert_eq!(
            used(Web::new(true, false), &["read_page"]),
            (vec![Search], true)
        );
        assert_eq!(Web::new(false, false), None);
    }

    #[test]
    fn web_and_folder_steps_run_out_independently() {
        let both = Tools::new(Web::new(true, true), Some(Tool::Folder)).unwrap();
        assert_eq!(both.remaining(9, 31), Some(both));
        assert_eq!(both.remaining(10, 1), Some(Tool::Folder.into()));
        assert_eq!(both.remaining(1, 32), Some(both.first.into()));
        assert_eq!(both.remaining(10, 32), None);
    }

    #[test]
    fn offering_document_creation_keeps_commands_on_the_computer() {
        let computer = Tool::Computer { edits: true };
        for web in [None, Web::new(true, true)] {
            let tools = Tools::with_document(Tools::new(web, Some(computer)));
            assert_eq!(tools.named("run_command"), computer);
            assert_eq!(tools.named("document_create"), Tool::Document);
            if let Some(web) = web {
                assert_eq!(tools.named("web_search"), Tool::Web(web));
            }
        }
    }

    #[test]
    fn what_is_used_first_takes_the_other_away() {
        let computer = Tool::Computer { edits: true };
        let tools = Tools::new(Web::new(true, true), Some(computer)).unwrap();
        for name in ["web_search", "read_page"] {
            assert_eq!(tools.named(name), tools.first);
        }
        for name in ["run_command", "give_file", "no such tool"] {
            assert_eq!(tools.named(name), computer);
            assert_eq!(Tools::from(computer).named("web_search"), computer);
        }
        let links = Links::new(vec!["https://example.com".into()]);
        let about = |tools: Tools| {
            let offer = tools.offer(&links).into_iter();
            let about = offer.map(|tool| tool["function"]["description"].to_string());
            about.filter(|about| about.contains(EITHER)).count()
        };
        assert_eq!((about(tools), about(computer.into())), (1, 0));
        let after = |kinds: &[&str]| {
            let parts: Vec<_> = kinds.iter().map(|kind| json!({ "type": kind })).collect();
            tools.after(&parts)
        };
        assert_eq!(after(&["text", "reasoning"]), Some(tools));
        assert_eq!(after(&["text", "page"]), Some(tools.first.into()));
        assert_eq!(after(&["search", "text"]), Some(tools.first.into()));
        assert_eq!(after(&["tool"]), Some(computer.into()));
        assert_eq!(after(&["tool", "page"]), None);
        assert_eq!(Tools::new(None, None), None);
        let web = Web::new(false, true);
        assert_eq!(Tools::new(web, None), web.map(|web| Tool::Web(web).into()));
    }
}
