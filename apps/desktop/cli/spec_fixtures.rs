//! Published ACI wire fixtures consumed by Phala tests.
//!
//! Producer-side construction is intentionally outside this crate. These
//! constants keep PAP tests on the relying-party boundary: parse and verify
//! artifacts exactly as a remote ACI service would send them.

use crate::aci::types::AttestationReport;
use crate::client::{host_of, AciClient};
use crate::transcript::{Transcript, ID_1, ID_2, ID_3, ID_4, ID_5, ID_6};
use crate::verify::ServiceVerification;
use serde_json::{json, Value};

#[path = "../aci-client/src/spec_fixtures.rs"]
mod report;
pub use report::{vector_report, KEYSET_NOT_AFTER};

const WIRE_FIXTURES: &str = include_str!("tests/fixtures/aci_wire_fixtures.json");

pub const TEST_NONCE: &str = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
pub const SERVED_AT: u64 = 1_750_000_000;

pub const REQUEST_BODY: &[u8] =
    br#"{"messages":[{"content":"hi","role":"user"}],"model":"demo-model"}"#;
pub const RESPONSE_BODY: &[u8] = br#"{"choices":[],"id":"chatcmpl-123"}"#;

pub fn renewed_report() -> AttestationReport {
    let mut report = vector_report();
    report.attestation.workload_keyset["not_after"] = json!(KEYSET_NOT_AFTER + 86_400);
    report.workload_keyset_digest = crate::checks::established_identity(&report)
        .expect("renewed fixture keyset parses")
        .keyset_digest;
    report
}

pub fn verified_transcript() -> Transcript {
    let mut transcript = Transcript::default();
    for check in [ID_1, ID_2, ID_3, ID_4, ID_5, ID_6] {
        transcript.pass(check, "verified service fixture");
    }
    transcript
}

pub fn verified_service(base_url: &str, report: AttestationReport) -> ServiceVerification {
    ServiceVerification {
        transcript: verified_transcript(),
        identity: Some(crate::checks::established_identity(&report).unwrap()),
        report,
        client: AciClient::new().unwrap(),
        base_url: base_url.to_owned(),
        host: host_of(base_url).unwrap(),
        observed_spki: None,
        tls_pins: vec!["c0".repeat(32)],
    }
}

pub fn vector_session_bytes() -> Vec<u8> {
    crate::aci::digest::jcs_bytes(&wire_fixture("session"))
        .expect("published session fixture canonicalizes")
}

pub fn vector_receipt_envelope() -> Value {
    wire_fixture("receipt")
}

pub fn vector_receipt_envelope_rewritten() -> Value {
    wire_fixture("rewritten_receipt")
}

fn wire_fixture(name: &str) -> Value {
    serde_json::from_str::<Value>(WIRE_FIXTURES).expect("published ACI wire fixtures parse")[name]
        .clone()
}
