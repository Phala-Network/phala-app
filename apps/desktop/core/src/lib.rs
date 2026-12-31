//! The client side of Phala, shared by the desktop shell, the CLI
//! and the backend: renderer contracts, the management API and its client,
//! the local endpoint, backend launch, the settings file, app paths and
//! owner-only file primitives. It links no database; its HTTP clients are the
//! management API client and the release-channel update check, and the
//! `server` feature adds the serving loop the backend's listeners share.

pub mod account;
pub mod agent_access;
pub mod agents;
pub mod brand;
pub mod client;
pub mod config;
pub mod contracts;
pub mod distribution;
pub mod launch;
pub mod listen;
pub mod lock;
pub mod logging;
pub mod maintenance;
pub mod paths;
pub mod protection;
pub mod protocol;
#[cfg(feature = "server")]
pub mod serve;
pub mod sse;
pub mod supervisor;
pub mod text;
pub mod transport;
pub mod ui_api;
mod ui_methods;
pub mod updates;
pub mod usage;

pub use account_types::endpoint;
pub use private_fs;
#[cfg(windows)]
pub use private_fs::windows_acl;

/// Seconds since the Unix epoch; 0 if the system clock is set before it.
pub fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}
