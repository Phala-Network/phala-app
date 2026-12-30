//! Phala's ACI relying-party side, shared by the desktop client and the chat
//! service: report appraisal and TLS pinned to an attested key.

pub mod aci;
#[cfg(test)]
mod spec_fixtures;

/// Select the provider used by the CLI and its verifier dependencies.
pub fn install_crypto_provider() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
}
