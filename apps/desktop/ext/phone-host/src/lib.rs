//! What Phala Chat needs of iPhone and Android beyond its shared UI, as a
//! Native Shell module. Secrets stay in Rust: TypeScript learns the state of
//! the key and gets opened answers, never a key or the sign-in token.

use nsh_core::prelude::*;

pub mod attest;
pub mod channel;
mod files;
#[cfg(target_os = "ios")]
mod ios;
mod lock;
#[cfg(feature = "mock-service")]
pub mod probe;
pub mod records;
pub mod secrets;
pub mod store;

mod native;

#[native_module("phone-host")]
fn module(registry: &mut Registry) {
    registry
        .module::<files::PhoneFiles>()
        .module::<lock::PhoneLock>()
        .module::<native::PhoneKey>()
        .class::<native::PhoneChats>()
        .class::<native::PhoneChannel>()
        .class::<native::PhoneRequest>();
    #[cfg(feature = "mock-service")]
    registry.module::<probe::PhoneProbe>();
}
