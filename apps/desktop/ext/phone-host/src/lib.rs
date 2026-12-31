//! What Phala Chat needs of iPhone and Android beyond its shared UI and
//! `chat-host`, as a Native Shell module.

use nsh_core::prelude::*;

#[cfg(target_os = "android")]
mod android;
mod browser;
mod clipboard;
mod files;
#[cfg(target_os = "ios")]
mod ios;
mod key_store;
mod lock;
#[cfg(feature = "mock-service")]
mod probe;
#[cfg(any(target_os = "ios", test))]
mod shared;
mod sign_in;

#[native_module("phone-host")]
fn module(registry: &mut Registry) {
    chat_host::keep_values_with(key_store::values);
    registry
        .setup(key_store::find_folders)
        .module::<browser::PhoneBrowser>()
        .module::<clipboard::PhoneClipboard>()
        .module::<files::PhoneFiles>()
        .module::<lock::PhoneLock>()
        .module::<sign_in::PhoneSignIn>();
    #[cfg(feature = "mock-service")]
    registry.module::<probe::PhoneProbe>();
}
