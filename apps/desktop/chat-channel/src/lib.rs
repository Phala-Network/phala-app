//! The sealed channel to the chat service: what it verifies before the first
//! request, and how every request is sealed.

mod attest;
mod channel;
mod receipt;

pub use aci_client::aci::release_list::{ReleaseList, ReleaseListError};
pub use aci_client::aci::verifier::{GatewayRelease, GatewayReleaseError};
pub use attest::{Check, Proof, Verifier};
pub use channel::{on_network, Channel, ChannelError, Credential, Reply, Request};
