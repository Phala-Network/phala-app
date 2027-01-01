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

/// The tools of a run. They come as a set, because not all go together: a page from
/// the web must not steer commands, and no query may carry a file out.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tools {
    /// The user lets the model search the web, or read what they linked.
    Web(Web),
    /// The user lets the model use their computer.
    Computer,
}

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

impl Tools {
    /// As the model is told of them.
    pub fn offer(self, links: &Links) -> Vec<Value> {
        match self {
            Self::Web(web) => web.offer(links),
            Self::Computer => workspace::tools(),
        }
    }

    /// Whether a run that took so many steps may take another one.
    pub fn has_step(self, taken: usize) -> bool {
        match self {
            // What opened nothing takes no page away, but a step.
            Self::Web(Web { searches, pages }) => (searches > 0 || pages > 0) && taken < LOOKUPS,
            Self::Computer => taken < workspace::STEPS,
        }
    }

    /// What a run with them holds more, besides its request.
    pub fn memory(self) -> usize {
        match self {
            Self::Web(Web { searches, pages }) => {
                let of = |left, bytes| if left > 0 { bytes } else { 0 };
                of(searches, search::SEARCH_BYTES) + of(pages, page::PAGE_BYTES)
            }
            Self::Computer => workspace::COMPUTER_BYTES,
        }
    }

    /// More bytes than any use needs.
    fn arguments_length(self) -> usize {
        match self {
            Self::Web(_) => 4096,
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
                    Tools::Web(web).has_step(0).then(|| {
                        let (lookup, left) = web.take(name);
                        web = left;
                        lookup
                    })
                })
                .collect();
            (used, Tools::Web(web).has_step(0))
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
}
