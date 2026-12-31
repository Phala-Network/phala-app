//! What each piece of a code is, as the text view of NSH tells it (nsh-base 0.12.0,
//! `syntax.rs` and `text_view/highlight.rs`, Apache-2.0): the same parser, rules, names of
//! languages and kinds. The page gives the pieces their colors.

use std::collections::HashMap;

use syntect::{
    dumps::from_uncompressed_data,
    parsing::{ParseState, Scope, ScopeStack, SyntaxReference, SyntaxSet},
};

#[cfg(target_arch = "wasm32")]
mod web;

/// In the order of `KINDS` in code-colors.ts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Comment,
    Keyword,
    String,
    Number,
    Title,
    Attribute,
    Type,
    Deletion,
    Bold,
    Italic,
    /// Settled by its text.
    Operator,
    /// Settled by its text.
    Storage,
}

pub struct Colors {
    set: SyntaxSet,
    kinds: HashMap<Scope, Option<Kind>>,
    /// What the key of a JSON object is in, with its quotes.
    json_key: Scope,
    /// Of the code that is read now.
    reading: Option<(ParseState, ScopeStack)>,
    at: u32,
}

impl Colors {
    /// With the rules of `nsh-syntaxes.bin`. None if they are not for this parser.
    pub fn new(rules: &[u8]) -> Option<Self> {
        Some(Self {
            set: from_uncompressed_data(rules).ok()?,
            kinds: HashMap::new(),
            json_key: Scope::new("meta.mapping.key.json").ok()?,
            reading: None,
            at: 0,
        })
    }

    /// Starts with a code. One in a language without rules has no pieces.
    pub fn begin(&mut self, language: &str) {
        self.reading =
            find(&self.set, language).map(|syntax| (ParseState::new(syntax), ScopeStack::new()));
        self.at = 0;
    }

    /// The pieces of the next line, with its end, that have a kind: where each begins and
    /// ends in the code, in UTF-16 units.
    pub fn line(&mut self, line: &str) -> Vec<(u32, u32, Kind)> {
        let Self {
            set,
            kinds,
            json_key,
            reading,
            at,
        } = self;
        let mut pieces: Vec<(u32, u32, Kind)> = Vec::new();
        let Some((state, scopes)) = reading else {
            return pieces;
        };
        let mut add = |text: &str, scopes: &ScopeStack| {
            let from = *at;
            *at += text.encode_utf16().count() as u32;
            let kind = scopes
                .as_slice()
                .iter()
                .rev()
                .find_map(|scope| *kinds.entry(*scope).or_insert_with(|| kind_of(*scope)))
                .map(|kind| match kind {
                    Kind::String if scopes.as_slice().contains(json_key) => Kind::Attribute,
                    kind => kind,
                })
                .and_then(|kind| settle(kind, text.trim()));
            let Some(kind) = kind.filter(|_| *at > from) else {
                return;
            };
            match pieces.last_mut() {
                Some((_, end, last)) if *end == from && *last == kind => *end = *at,
                _ => pieces.push((from, *at, kind)),
            }
        };
        // One that cannot be parsed stays plain, and the next goes on with the scopes before it.
        let Ok(operations) = state.parse_line(line, set) else {
            add(line, &ScopeStack::new());
            return pieces;
        };
        let mut cursor = 0;
        for (index, operation) in operations {
            add(&line[cursor..index], scopes);
            let _ = scopes.apply(&operation);
            cursor = index;
        }
        add(&line[cursor..], scopes);
        pieces
    }
}

/// By a whole info string, and else by its first word (`ts title="a.ts"`, `ts{1,3}`, `{.python}`).
fn find<'a>(set: &'a SyntaxSet, language: &str) -> Option<&'a SyntaxReference> {
    let language = language.trim();
    named(set, language).or_else(|| {
        let rest = match language.strip_prefix('{') {
            Some(braced) => braced.strip_prefix('.').unwrap_or(braced),
            None => language,
        };
        let first = rest
            .split(|c: char| c.is_whitespace() || matches!(c, ',' | '{' | '}'))
            .next()?;
        let is_number = first.bytes().all(|b| b.is_ascii_digit());
        (first.len() < language.len() && !is_number).then(|| named(set, first))?
    })
}

fn named<'a>(set: &'a SyntaxSet, language: &str) -> Option<&'a SyntaxReference> {
    let name = language.to_ascii_lowercase();
    let token = match name.as_str() {
        "" | "text" | "txt" | "plain" | "plaintext" => return None,
        "shell" | "console" | "shellscript" | "shellsession" => "sh",
        "golang" => "go",
        "jsx" | "javascriptreact" => "tsx",
        "mjs" | "cjs" => "js",
        "c++" => "cpp",
        "c#" | "csharp" => "cs",
        "f#" | "fsharp" => "F#",
        "jsonc" | "json5" => "json",
        "objective-c" | "objectivec" | "objc" | "obj-c" => "m",
        "obj-c++" => "mm",
        "docker" | "containerfile" => "Dockerfile",
        "make" => "Makefile",
        "vue" | "svelte" => "html",
        "plist" | "xsl" | "atom" | "xjb" | "wsf" => "xml",
        "mkd" | "mkdown" | "gfm" | "mdx" => "md",
        "ipython" | "python3" => "py",
        "php-template" => "php",
        "nginxconf" => "nginx",
        "apache" | "apacheconf" => "htaccess",
        "fortran" => "f90",
        "scheme" => "scm",
        "delphi" => "pas",
        "x86asm" => "asm",
        "dos" => "bat",
        "osascript" => "applescript",
        "django" => "jinja",
        _ => language,
    };
    set.find_syntax_by_token(token)
        .filter(|syntax| syntax.name != "Plain Text")
}

/// What `text` is where its scope leaves it open. An operator that is a symbol is plain.
fn settle(kind: Kind, text: &str) -> Option<Kind> {
    const DECLARING: &[&str] = &[
        "let",
        "const",
        "var",
        "static",
        "mut",
        "fn",
        "func",
        "function",
        "def",
        "class",
        "struct",
        "enum",
        "union",
        "trait",
        "impl",
        "type",
        "interface",
        "module",
        "mod",
        "namespace",
        "typedef",
        "val",
        "extern",
        "async",
    ];
    match kind {
        Kind::Operator => text
            .chars()
            .all(|c| c.is_ascii_alphabetic())
            .then_some(kind),
        Kind::Storage if DECLARING.contains(&text) => Some(Kind::Keyword),
        Kind::Storage => Some(Kind::Type),
        kind => Some(kind),
    }
}

/// None lets the scope around it decide.
fn kind_of(scope: Scope) -> Option<Kind> {
    let scope = scope.build_string();
    let is = |prefix: &str| {
        scope
            .strip_prefix(prefix)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('.'))
    };
    let any = |prefixes: &[&str]| prefixes.iter().any(|prefix| is(prefix));
    Some(if any(&["meta.object-literal.key", "meta.mapping.key"]) {
        Kind::Attribute
    } else if any(&["punctuation", "invalid", "meta", "source", "text"]) {
        return None;
    } else if is("comment") {
        Kind::Comment
    } else if any(&["string", "constant.character.escape"]) {
        Kind::String
    } else if any(&[
        "constant",
        "support.constant",
        "variable.other.constant",
        "entity.name.constant",
    ]) {
        Kind::Number
    } else if any(&[
        "support.type.property-name",
        "entity.other.attribute-name",
        "variable.parameter",
        "variable.language",
        "variable.other.property",
        "variable.other.object.property",
        "variable.other.member",
        "entity.name.tag.yaml",
        "entity.name.tag.toml",
    ]) || (is("variable.other") && scope.ends_with(".shell"))
    {
        Kind::Attribute
    } else if any(&[
        "support.function.builtin",
        "support.macro",
        "support.type",
        "entity.name.tag",
    ]) {
        Kind::Type
    } else if is("keyword.operator") {
        Kind::Operator
    } else if is("storage.type") {
        const DECLARING: &[&str] = &[
            "class",
            "enum",
            "function",
            "impl",
            "interface",
            "module",
            "namespace",
            "struct",
            "trait",
            "type.type",
            "union",
            "def",
            "fn",
        ];
        if scope.split('.').count() <= 3 {
            Kind::Storage
        } else if DECLARING
            .iter()
            .any(|kind| scope["storage.type.".len()..].starts_with(kind))
        {
            Kind::Keyword
        } else {
            Kind::Type
        }
    } else if any(&[
        "keyword",
        "storage",
        "entity.name.section",
        "markup.heading",
    ]) {
        Kind::Keyword
    } else if any(&[
        "entity.name",
        "entity.other.inherited-class",
        "support.function",
        "support.class",
        "variable.function",
    ]) {
        Kind::Title
    } else if is("markup.inserted") {
        Kind::String
    } else if is("markup.deleted") {
        Kind::Deletion
    } else if is("markup.bold") {
        Kind::Bold
    } else if is("markup.italic") {
        Kind::Italic
    } else {
        return None;
    })
}
