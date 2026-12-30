//! Names shared by release packaging and command registration.

use std::sync::LazyLock;

use indexmap::IndexMap;
use serde::Deserialize;

pub const CLI: &str = "private-ai-proxy";

/// The alias added after 0.17.0. Another program's file under this name is
/// left alone and never blocks an update, a registration or its removal.
pub const PHALA_AI: &str = "phala-ai";

/// The Windows `.cmd` file of an alias. A `.cmd` shim cannot set the
/// executable's `argv[0]`, so it names the alias it runs as (`%~n0`) in the
/// environment instead, as the npm launcher and symlinks do through `argv[0]`.
/// The Windows archive ships the same file (`scripts/package-cli.mjs`).
pub const ALIAS_SHIM: &[u8] = include_bytes!("../../cli/manage/alias.cmd");

#[derive(Deserialize)]
struct Distribution {
    binaries: IndexMap<String, String>,
    aliases: Vec<String>,
}

static DISTRIBUTION: LazyLock<Distribution> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../packaging/distribution.json"))
        .expect("desktop packaging manifest is valid JSON")
});

pub fn binaries() -> impl Iterator<Item = &'static str> {
    DISTRIBUTION.binaries.keys().map(String::as_str)
}

pub fn aliases() -> impl Iterator<Item = &'static str> {
    DISTRIBUTION.aliases.iter().map(String::as_str)
}

pub fn commands() -> impl Iterator<Item = &'static str> {
    std::iter::once(CLI).chain(aliases())
}
