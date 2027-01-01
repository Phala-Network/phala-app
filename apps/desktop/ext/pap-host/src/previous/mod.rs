//! What this app does only for installations of 0.17.0 and earlier. Everything
//! here goes when those no longer need to update; docs/distribution.md, "Support
//! for 0.17.0 and earlier", says what else goes with it.

// The App Store app keeps its identifier and is updated by the App Store.
#[cfg(not(feature = "mac-app-store"))]
pub mod copy;
#[cfg(not(feature = "mac-app-store"))]
pub mod login;
mod reopen;

use nsh_core::element::desktop;

/// Restarts after an update, which may have renamed the app.
pub fn restart() {
    match reopen::open_renamed() {
        Ok(true) => desktop::quit(),
        Ok(false) => desktop::restart(),
        Err(error) => {
            tracing::warn!("Cannot open the renamed app: {error}");
            desktop::restart();
        }
    }
}
