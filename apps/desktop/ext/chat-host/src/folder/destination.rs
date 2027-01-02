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

fn allowed(part: &str) -> bool {
    if !component(part) || part.contains(invisible) {
        return false;
    }
    let name = ComposingNormalizer::new_nfkc()
        .normalize(part)
        .to_uppercase();
    component(&name)
        && !name.starts_with('.')
        && !name.ends_with(".APP")
        && !name.contains(['<', '>', '"', '|', '?', '*'])
        && !matches!(
            name.as_str(),
            "AGENTS.MD"
                | "CLAUDE.MD"
                | "GEMINI.MD"
                | "SKILL.MD"
                | "CMAKELISTS.TXT"
                | "REQUIREMENTS.TXT"
        )
}

pub(super) fn relative(path: &str) -> bool {
    path.len() <= 2048 && path.split('/').count() <= 32 && path.split('/').all(allowed)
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
