//! The chat service from an app, for desktop and phones: what a web page does
//! with the TypeScript verifier and WebAssembly. The app's own host says
//! where secrets are kept with [`keep_values_with`]; TypeScript never sees the sign-in.

mod channel;
mod copy;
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
pub use sign_in::{
    forget_keys, forget_sign_in, give_up_key, holds_key, keep_sign_in, key_ended, keys_to_end,
    payer_credential, payers, remove_payer, use_payer, GivenUp,
};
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
    #[cfg(feature = "microphone")]
    registry
        .module::<microphone::Microphone>()
        .module::<microphone::LocalSpeech>();
    #[cfg(feature = "voices")]
    registry.module::<voices::LocalVoices>();
}

fn failure(code: &'static str, message: impl ToString) -> JsError {
    JsError::Error(message.to_string()).with_code(code)
}
