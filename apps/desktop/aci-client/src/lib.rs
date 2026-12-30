//! Phala's ACI relying-party side, shared by the desktop client and the chat
//! service: report appraisal and TLS pinned to an attested key.

#[cfg(all(feature = "test-root", not(debug_assertions)))]
compile_error!("`test-root` trusts hardware that a test made: it is for tests only");

pub mod aci;
#[cfg(test)]
mod spec_fixtures;

/// Select the provider used by the CLI and its verifier dependencies.
pub fn install_crypto_provider() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
}
