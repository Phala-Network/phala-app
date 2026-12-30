//! Receipts of a gateway on test hardware.

use aci_client::aci::{identity::workload_keyset_digest, receipt::receipt_signing_input};
use chat_channel::{GatewayRelease, Verifier};
use ed25519_dalek::{Signer, SigningKey};
use serde_json::{json, Value};
use test_hardware::{Machine, Vendor};
use tokio::net::TcpListener;

const EXPIRES: u64 = 1_800_000_000;

struct Gateway {
    machine: Machine,
    key: SigningKey,
    keyset: Value,
    collateral: String,
    root: Vec<u8>,
}

impl Gateway {
    async fn start() -> Self {
        let vendor = Vendor::new();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let collateral = vendor.serve(listener).await.unwrap();
        let key = SigningKey::from_bytes(&[5; 32]);
        let keyset = json!({
            "subject": null, "not_after": EXPIRES, "e2ee_public_keys": [],
            "tls_public_keys": [{ "spki_sha256": "ab".repeat(32) }],
            "receipt_signing_keys": [{
                "key_id": "receipts", "algo": "ed25519",
                "public_key": hex::encode(key.verifying_key().as_bytes()),
            }],
        });
        Self {
            machine: Machine::running(&vendor, "gateway"),
            root: vendor.root().to_vec(),
            key,
            keyset,
            collateral,
        }
    }

    fn receipt(&self, change: Value) -> Value {
        let mut receipt = json!({
            "api_version": "aci/1", "receipt_id": "1", "served_at": EXPIRES - 60, "key_id": "receipts",
            "workload_keyset_digest": workload_keyset_digest(&self.keyset).unwrap(),
        });
        let change = change.as_object().unwrap().clone();
        receipt.as_object_mut().unwrap().extend(change);
        let signed = receipt_signing_input(&receipt).unwrap();
        receipt["signature"] = hex::encode(self.key.sign(&signed).to_bytes()).into();
        receipt
    }

    async fn refute(&self, machine: &Machine, receipt: &Value) -> Option<String> {
        let release = machine
            .measurements(Some(json!({ "gateway.test": "ab".repeat(32) })))
            .to_string();
        let nonce = "11".repeat(32);
        let report = self.machine.report(&nonce, self.keyset.clone()).to_string();
        Verifier::new(vec![GatewayRelease::parse(release.as_bytes()).unwrap()])
            .with_test_root(self.collateral.clone(), self.root.clone())
            .refute_receipt(receipt, report.as_bytes(), &nonce)
            .await
    }
}

#[tokio::test]
async fn a_receipt_proves_only_what_a_released_gateway_signed_in_time() {
    let gateway = Gateway::start().await;
    let refute = async |receipt: Value| gateway.refute(&gateway.machine, &receipt).await;
    assert_eq!(refute(gateway.receipt(json!({}))).await, None);

    let mut edited = gateway.receipt(json!({}));
    edited["receipt_id"] = "2".into();
    let wrong = "the receipt's signature is wrong".to_owned();
    assert_eq!(refute(edited).await, Some(wrong));
    for change in [
        json!({ "api_version": "aci/2" }),
        json!({ "workload_keyset_digest": "sha256:00" }),
        json!({ "key_id": "other" }),
        json!({ "served_at": EXPIRES }),
        json!({ "served_at": "now" }),
    ] {
        let told = refute(gateway.receipt(change.clone())).await;
        assert!(told.is_some(), "{change}");
    }

    let other = Machine::running(&Vendor::new(), "another program");
    let told = gateway.refute(&other, &gateway.receipt(json!({}))).await;
    assert!(told.is_some());
}
