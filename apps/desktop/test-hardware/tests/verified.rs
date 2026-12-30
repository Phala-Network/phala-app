//! The desktop's verifier finds nothing wrong with a test machine, but only
//! when it is given the test's root.

use std::time::{SystemTime, UNIX_EPOCH};

use aci_client::aci::verifier::{
    AppraisalInputs, ChannelEvidence, CheckId, CustodyEvidence, GatewayRelease, QuoteSource,
    appraise_report,
};
use serde_json::json;
use test_hardware::{Machine, Vendor};
use tokio::net::TcpListener;

#[tokio::test]
async fn a_test_machine_passes_every_check_under_its_own_root_alone() {
    let (vendor, other) = (Vendor::new(), Vendor::new());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let pccs_url = &vendor.serve(listener).await.unwrap();
    let machine = Machine::running(&vendor, "service");
    let nonce = "ab".repeat(32);
    let keyset = json!({
        "subject": null, "not_after": u32::MAX, "receipt_signing_keys": [], "tls_public_keys": [],
        "e2ee_public_keys": [{
            "key_id": "k", "algo": "ohttp-mlkem768-x25519-hkdf-sha256-aes-256-gcm", "public_key": "ab",
        }],
    });
    let report = serde_json::from_value(machine.report(&nonce, keyset)).unwrap();
    let release = machine.measurements(None).to_string();
    let releases = [GatewayRelease::parse(release.as_bytes()).unwrap()];
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    let appraise = async |quote| {
        let inputs = AppraisalInputs {
            report: &report,
            nonce: Some(&nonce),
            now_secs: now.as_secs(),
            expiry_waived: false,
            quote,
            accepted_composes: &[],
            accepted_releases: Some(&releases),
            custody: CustodyEvidence::NotConfigured { reason: "" },
            channel: ChannelEvidence::Unobservable { reason: "" },
            explain: false,
        };
        let results = appraise_report(inputs).await.unwrap().results;
        let failed = results.into_iter().filter(|result| !result.passed());
        failed
            .map(|result| (result.id, result.detail))
            .collect::<Vec<_>>()
    };

    let root = |root| QuoteSource::TestRoot { pccs_url, root };
    let left = appraise(root(vendor.root())).await;
    let ids: Vec<_> = left.iter().map(|(id, _)| *id).collect();
    assert_eq!(ids, [CheckId::Custody, CheckId::Channel], "{left:?}");

    for quote in [root(other.root()), QuoteSource::Online { pccs_url }] {
        let failed = appraise(quote).await;
        assert!(
            failed.iter().any(|(id, _)| *id == CheckId::Quote),
            "{failed:?}"
        );
    }
}
