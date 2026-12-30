//! Who decides whether a sealing key belongs to the chat service's secure hardware.

use futures_util::future::BoxFuture;

/// Checks an attestation report that was asked for with `nonce`.
///
/// This is the seam for the shared verifier (`aci-client`). Nothing here
/// verifies hardware quotes, so that there is only one place that does.
pub trait Attestor: Send + Sync {
    /// Until when (Unix seconds) `key`, the hex key configuration, may be used.
    /// An error says why it may not be used at all.
    fn attest<'a>(
        &'a self,
        report: &'a [u8],
        nonce: &'a str,
        key: &'a str,
    ) -> BoxFuture<'a, Result<u64, String>>;
}

/// Accepts nothing: what an app has until the shared verifier is linked.
pub struct NoVerifier;

impl Attestor for NoVerifier {
    fn attest<'a>(
        &'a self,
        _report: &'a [u8],
        _nonce: &'a str,
        _key: &'a str,
    ) -> BoxFuture<'a, Result<u64, String>> {
        Box::pin(async { Err("this app has no attestation verifier".to_owned()) })
    }
}

#[cfg(feature = "mock-service")]
pub mod mock {
    use std::time::{SystemTime, UNIX_EPOCH};

    use aci_protocol::types::AttestationReport;
    use ed25519_dalek::{Signature, SigningKey};

    use super::{Attestor, BoxFuture};

    pub const KEY_ALGO: &str = "ohttp-mlkem768-x25519-hkdf-sha256-aes-256-gcm";

    /// Stands in for the hardware vendor's key. It proves nothing.
    pub fn hardware() -> SigningKey {
        SigningKey::from_bytes(&[42; 32])
    }

    /// The checks of a real report, but for the hardware quote: the mock
    /// service signs the report data with [`hardware`] instead.
    pub struct MockAttestor;

    impl Attestor for MockAttestor {
        fn attest<'a>(
            &'a self,
            report: &'a [u8],
            nonce: &'a str,
            key: &'a str,
        ) -> BoxFuture<'a, Result<u64, String>> {
            Box::pin(async move { check(report, nonce, key) })
        }
    }

    fn check(body: &[u8], nonce: &str, key: &str) -> Result<u64, String> {
        let report: AttestationReport =
            serde_json::from_slice(body).map_err(|error| error.to_string())?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|error| error.to_string())?
            .as_secs();
        let bound =
            aci_verify::report::validate_aci_report_binding(&report, Some(nonce), now, None)
                .map_err(|error| error.to_string())?;
        let signature = report.attestation.evidence["mock_signature"]
            .as_str()
            .and_then(|signature| hex::decode(signature).ok())
            .and_then(|signature| Signature::from_slice(&signature).ok())
            .ok_or("the report has no mock signature")?;
        hardware()
            .verifying_key()
            .verify_strict(&bound.report_data, &signature)
            .map_err(|_| "the report is not from the mock hardware")?;
        bound
            .keyset
            .e2ee_public_keys
            .iter()
            .any(|listed| listed.algo == KEY_ALGO && listed.public_key_hex == key)
            .then_some(bound.keyset.not_after)
            .ok_or_else(|| "the report does not list the sealing key".to_owned())
    }
}
