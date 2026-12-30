//! The published ACI report of the spec test vectors. The CLI's fixtures
//! include this file too.

use crate::aci::types::{
    AttestationEnvelope, AttestationReport, ServiceCapabilities, SourceProvenance,
};
use serde_json::json;

/// The published keyset's `not_after` (2027-01-15 UTC). It is part of the
/// keyset whose digest, `report_data` and signed receipts the spec test
/// vectors pin, so it cannot move: tests compare it against `SERVED_AT`, the
/// fixtures' own clock, never the system clock.
pub const KEYSET_NOT_AFTER: u64 = 1_800_000_000;

pub fn vector_report() -> AttestationReport {
    AttestationReport {
        api_version: "aci/1".to_string(),
        workload_keyset_digest:
            "sha256:53a5cd44b30dcc51999754c719f2628a041f174ecbf9662a6f8e898a10cd9371".to_string(),
        attestation: AttestationEnvelope {
            tee_type: "tdx".to_string(),
            workload_keyset: json!({
                "subject": "dstack-app://example-app",
                "not_after": KEYSET_NOT_AFTER,
                "receipt_signing_keys": [{
                    "key_id": "receipt-1",
                    "algo": "ed25519",
                    "public_key": "8139770ea87d175f56a35466c34c7ecccb8d8a91b4ee37a25df60f5b8fc9b394",
                }],
                "e2ee_public_keys": [{
                    "key_id": "e2ee-1",
                    "algo": "x25519-aes-256-gcm-hkdf-sha256",
                    "public_key": "5dfedd3b6bd47f6fa28ee15d969d5bb0ea53774d488bdaf9df1c6e0124b3ef22",
                }],
                "tls_public_keys": [{
                    "domain": "api.example.com",
                    "spki_sha256": "c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0",
                }],
            }),
            report_data_hex: "df2174d28130852b413646a3786927b93e94c11d770268b65def8bdba45cb49e"
                .to_string(),
            source_provenance: SourceProvenance::default(),
            // Evidence is outside the keyset digest. Under the dstack policy a
            // keyset with domain-scoped TLS entries declares which one clients
            // pin (spec 4.2).
            evidence: json!({
                "app_compose": "{}",
                "downstream_tls_binding": {
                    "domain": "api.example.com",
                    "spki_sha256": "c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0",
                },
            }),
        },
        service_capabilities: ServiceCapabilities {
            supported_e2ee_versions: vec!["2".to_string()],
            serving: "aggregator".to_string(),
            ..Default::default()
        },
    }
}
