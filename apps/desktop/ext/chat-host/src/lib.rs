//! The chat service from an app, for desktop and phones: what a web page does
//! with the TypeScript verifier and WebAssembly. The app's own host gives the
//! sign-in with [`sign_in_with`]; TypeScript never sees it.

mod channel;
mod copy;
#[cfg(feature = "microphone")]
mod microphone;
mod records;

use nsh_core::prelude::*;

pub use channel::{sign_in_with, SignIn};
pub use chat_channel::Credential;
pub use copy::copies;

#[native_module("chat-host")]
fn module(registry: &mut Registry) {
    registry
        .class::<channel::ChatChannel>()
        .class::<channel::ChatRequest>()
        .class::<copy::ChatCopy>()
        .module::<channel::ChatReceipts>()
        .module::<records::ChatRecords>();
    #[cfg(feature = "microphone")]
    registry.module::<microphone::Microphone>();
}

fn failure(code: &'static str, message: impl ToString) -> JsError {
    JsError::Error(message.to_string()).with_code(code)
}
