//! The chat service from an app, for desktop and phones: what a web page does
//! with the TypeScript verifier and WebAssembly. The app's own host says
//! where secrets are kept with [`keep_values_with`]; TypeScript never sees the sign-in.

pub mod account;
mod channel;
mod copy;
#[cfg(feature = "folder-read")]
mod folder;
#[cfg(feature = "microphone")]
mod microphone;
mod records;
mod releases;
mod sealed_values;
mod sign_in;
mod values;
#[cfg(feature = "voices")]
mod voices;

use nsh_core::prelude::*;

pub use chat_channel::Credential;
pub use copy::copies;
pub use sealed_values::{Opened, SealedValues, KEY_SERVICE};
pub use sign_in::{forget_keys, forget_sign_in, holds_key, keep_sign_in, keys_to_end, GivenUp};
pub use values::keep_values_with;

#[native_module("chat-host")]
fn module(registry: &mut Registry) {
    registry
        .class::<channel::ChatChannel>()
        .class::<channel::ChatRequest>()
        .class::<copy::ChatCopy>()
        .module::<copy::ChatCopies>()
        .module::<channel::ChatReceipts>()
        .module::<releases::ChatReleases>()
        .module::<values::ChatValues>()
        .module::<records::ChatRecords>();
    #[cfg(feature = "folder-read")]
    registry.module::<folder::ChatFolders>();
    #[cfg(feature = "microphone")]
    registry
        .module::<microphone::Microphone>()
        .module::<microphone::LocalSpeech>();
    #[cfg(feature = "voices")]
    registry.module::<voices::LocalVoices>();
}

/// Work that may take a while, away from the window's thread. Nothing when it broke off.
async fn aside<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    let done = chat_channel::on_network(async { tokio::task::spawn_blocking(work).await });
    done.await.ok()?.ok()
}

fn failure(code: &'static str, message: impl ToString) -> JsError {
    JsError::Error(message.to_string()).with_code(code)
}

#[test]
fn folder_module_is_only_exposed_by_opt_in_builds() {
    let modules = __nsh_native_module().module_specs();
    let folders = modules.iter().find(|module| module.name == "ChatFolders");
    assert_eq!(folders.is_some(), cfg!(feature = "folder-read"));
    if let Some(module) = folders {
        let mut names: Vec<_> = module.functions.iter().map(|f| f.name).collect();
        names.sort_unstable();
        assert_eq!(names, ["choose", "control", "read"]);
    }
}
