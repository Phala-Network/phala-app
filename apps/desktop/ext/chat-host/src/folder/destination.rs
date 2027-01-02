//! Apply the same destination policy to creation and any future rename or
//! move. Hidden directories, app bundles and these instruction/build files
//! can be loaded automatically, turning a document into instructions.
use super::files::component;
use icu_normalizer::ComposingNormalizer;
use icu_properties::{
    props::{DefaultIgnorableCodePoint, GeneralCategory},
    CodePointMapData, CodePointSetData,
};
use std::path::{Component, Path};

pub(super) const REFUSAL: &str = "This name is hidden, reserved, misleading or may be loaded automatically by another program. Choose another visible document name and folder.";

pub(super) fn invisible(c: char) -> bool {
    c.is_control()
        || (c.is_whitespace() && c != ' ')
        || CodePointSetData::new::<DefaultIgnorableCodePoint>().contains(c)
        || CodePointMapData::<GeneralCategory>::new().get(c) == GeneralCategory::Format
}

// A device name is still reserved with one or more extensions. NFKC
// folds superscript ports (COM¹ etc.) into this same test on every OS.
fn device(name: &str) -> bool {
    let stem = name
        .split_once('.')
        .map_or(name, |(stem, _)| stem)
        .trim_end();
    matches!(stem, "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        || matches!(
            stem.as_bytes(),
            [b'C', b'O', b'M', b'1'..=b'9'] | [b'L', b'P', b'T', b'1'..=b'9']
        )
}

// Default instruction filenames. The hidden-directory rule also covers
// .cursor/rules, .claude/rules and .github/instructions/*.instructions.md.
const AUTOMATIC: &[&str] = &[
    // Codex https://learn.chatgpt.com/docs/agent-configuration/agents-md
    // Cursor also reads AGENTS.md https://cursor.com/docs/context/rules
    "AGENTS.MD",
    "AGENTS.OVERRIDE.MD",
    // Claude Code https://code.claude.com/docs/en/memory
    "CLAUDE.MD",
    "CLAUDE.LOCAL.MD",
    // https://code.claude.com/docs/en/skills
    "SKILL.MD",
    // Gemini CLI https://geminicli.com/docs/cli/gemini-md/
    "GEMINI.MD",
    // GitHub Copilot also reads AGENTS.md, CLAUDE.md and GEMINI.md.
    // https://docs.github.com/en/copilot/how-tos/copilot-on-github/customize-copilot/add-custom-instructions/add-repository-instructions
    "COPILOT-INSTRUCTIONS.MD",
    // Build and dependency tools.
    "CMAKELISTS.TXT",
    "REQUIREMENTS.TXT",
];

fn allowed(part: &str) -> bool {
    if !component(part) {
        return false;
    }
    let name = ComposingNormalizer::new_nfkc()
        .normalize(part)
        .to_uppercase();
    component(&name)
        && !device(&name)
        && !name.starts_with('.')
        && !name.ends_with(".APP")
        && !name.contains(['<', '>', '"', '|', '?', '*'])
        && !AUTOMATIC.contains(&name.as_str())
}

// The picker can grant a root containing emoji variation selectors or
// joiners. Only model-supplied components need the stricter display rule.
fn visible(part: &str, moving: bool) -> bool {
    allowed(part)
        && !part.contains(|c| invisible(c) && !(moving && matches!(c, '\u{a0}' | '\u{202f}')))
}

pub(super) fn relative(path: &str) -> bool {
    checked(path, false)
}

#[cfg(feature = "folder-move")]
pub(super) fn movable(path: &str) -> bool {
    checked(path, true)
}

fn checked(path: &str, moving: bool) -> bool {
    path.len() <= 2048
        && path.split('/').count() <= 32
        && path.split('/').all(|part| visible(part, moving))
}

// On Windows canonicalize uses GetFinalPathNameByHandleW and exposes the
// UNC target of a mapped drive. cap-std cannot publish or remove our stage
// there. Check both names before creating even an empty temporary file.
#[cfg(windows)]
pub(super) fn local(path: &Path) -> bool {
    use std::path::Prefix;
    matches!(path.components().next(), Some(Component::Prefix(prefix))
        if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
}

pub(super) fn root(path: &Path) -> bool {
    path.components().all(|part| match part {
        Component::Normal(name) => name.to_str().is_some_and(allowed),
        Component::Prefix(_) | Component::RootDir => true,
        _ => false,
    })
}

// GetFinalPathNameByHandleW with FILE_NAME_NORMALIZED expands every 8.3
// alias. Check the directories we actually opened, including ancestors of
// the destination. A literal tilde in a long name is harmless.
#[cfg(windows)]
pub(super) fn opened(
    picked: &cap_std::fs::Dir,
    parent: &cap_std::fs::Dir,
    moving: bool,
) -> std::io::Result<()> {
    use std::io::ErrorKind::InvalidFilename;
    let long =
        |dir: &cap_std::fs::Dir| winx::file::get_file_path(&dir.try_clone()?.into_std_file());
    let base = long(picked)?;
    let path = long(parent)?;
    let parts = path.strip_prefix(&base).map_err(|_| InvalidFilename)?;
    if !local(&base)
        || !root(&base)
        || !parts
            .iter()
            .all(|name| name.to_str().is_some_and(|s| visible(s, moving)))
    {
        return Err(InvalidFilename.into());
    }
    Ok(())
}
