//! What this instance shows to be believed: an ACI report whose quote binds
//! the sealing key that was made in its memory.

use std::time::Duration;

use aci_client::aci::identity::{
    attestation_statement, is_valid_nonce, report_data, report_data_slot, workload_keyset_digest,
};
use aci_client::aci::types::{
    AttestationEnvelope, AttestationReport, KeyedPublicKey, ServiceCapabilities, SourceProvenance,
    WorkloadKeyset,
};
use serde_json::Value;
use tokio::sync::Semaphore;

use crate::error::{Error, ErrorKind, Result};
use crate::guest::{Guest, GuestError};
use crate::now_ms;

const HOUR: u64 = 60 * 60;
/// How long a client may rely on one report, at least.
const KEYSET_HOURS: u64 = 24;
/// Quotes are slow, and anybody may ask for one.
const QUOTES_AT_ONCE: usize = 4;
const QUOTE_WAIT: Duration = Duration::from_secs(10);

pub struct Proof {
    guest: Guest,
    sealing_key: KeyedPublicKey,
    source: SourceProvenance,
    turns: Semaphore,
}

impl Proof {
    pub fn new(guest: Guest, sealing_key: KeyedPublicKey, source: SourceProvenance) -> Self {
        Self {
            guest,
            sealing_key,
            source,
            turns: Semaphore::new(QUOTES_AT_ONCE),
        }
    }

    /// The same for an hour, so that its digest is too.
    fn keyset(&self) -> WorkloadKeyset {
        let hour = now_ms().unsigned_abs() / 1000 / HOUR;
        WorkloadKeyset {
            subject: None,
            not_after: (hour + 1 + KEYSET_HOURS) * HOUR,
            // It signs no receipts: those of the gateway are passed on.
            receipt_signing_keys: Vec::new(),
            e2ee_public_keys: vec![self.sealing_key.clone()],
            // Nothing private is served but inside the seal.
            tls_public_keys: Vec::new(),
        }
    }

    /// Whether this machine can prove itself at all.
    pub async fn try_out(&self) -> Result<(), GuestError> {
        self.guest.evidence([0; 64]).await.map(drop)
    }

    pub async fn report(&self, nonce: &str) -> Result<AttestationReport> {
        if !is_valid_nonce(nonce) {
            return Err(ErrorKind::InvalidRequest.into());
        }
        let busy = |_| Error::from(ErrorKind::Service).retry_after(5);
        let _turn = tokio::time::timeout(QUOTE_WAIT, self.turns.acquire())
            .await
            .map_err(busy)?;
        let service = || Error::from(ErrorKind::Service);
        let workload_keyset: Value = serde_json::to_value(self.keyset()).map_err(|_| service())?;
        let workload_keyset_digest =
            workload_keyset_digest(&workload_keyset).map_err(|_| service())?;
        let statement =
            attestation_statement(&workload_keyset_digest, Some(nonce)).map_err(|_| service())?;
        let report_data = report_data(&statement);
        let evidence = self.guest.evidence(report_data_slot(report_data)).await;
        let evidence = evidence.map_err(|error| {
            tracing::error!(%error, "no quote");
            service()
        })?;
        Ok(AttestationReport {
            api_version: "aci/1".into(),
            workload_keyset_digest,
            attestation: AttestationEnvelope {
                tee_type: "tdx".into(),
                workload_keyset,
                report_data_hex: hex::encode(report_data),
                source_provenance: self.source.clone(),
                evidence,
            },
            service_capabilities: ServiceCapabilities {
                supported_e2ee_versions: vec!["3".into()],
                ..ServiceCapabilities::default()
            },
        })
    }
}
