//! Receipts of a gateway on test hardware.

use aci_client::aci::{identity::workload_keyset_digest, receipt::receipt_signing_input};
use chat_channel::{ChannelError, GatewayRelease, Verifier};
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
        Self::of(Vendor::new()).await
    }

    async fn of(vendor: Vendor) -> Self {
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
        self.refute_with(&self.collateral, &self.root, machine, receipt)
            .await
            .unwrap()
    }

    async fn refute_with(
        &self,
        collateral: &str,
        root: &[u8],
        machine: &Machine,
        receipt: &Value,
    ) -> Result<Option<String>, ChannelError> {
        let release = machine
            .measurements(Some(json!({ "gateway.test": "ab".repeat(32) })))
            .to_string();
        let nonce = "11".repeat(32);
        let report = self.machine.report(&nonce, self.keyset.clone()).to_string();
        Verifier::new(vec![GatewayRelease::parse(release.as_bytes()).unwrap()])
            .with_test_root(collateral.to_owned(), root.to_vec())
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

#[tokio::test]
async fn without_the_vendors_certificates_a_receipt_stays_open_unless_it_is_wrong() {
    let gateway = Gateway::start().await;
    let nobody = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gone = format!("http://{}", nobody.local_addr().unwrap());
    drop(nobody);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let broken = format!("http://{}", listener.local_addr().unwrap());
    let app = axum::Router::new().fallback(|| async { axum::http::StatusCode::BAD_GATEWAY });
    tokio::spawn(async move { axum::serve(listener, app).await });

    let machine = &gateway.machine;
    let other = Machine::running(&Vendor::new(), "another program");
    let good = gateway.receipt(json!({}));
    let mut edited = good.clone();
    edited["receipt_id"] = "2".into();
    for collateral in [gone, broken] {
        let refute = async |machine, receipt| {
            let root = &gateway.root;
            gateway
                .refute_with(&collateral, root, machine, receipt)
                .await
        };
        let open = refute(machine, &good).await;
        assert!(
            matches!(open, Err(ChannelError::Attestation(_))),
            "{open:?}"
        );
        assert!(matches!(refute(machine, &edited).await, Ok(Some(_))));
        assert!(matches!(refute(&other, &good).await, Ok(Some(_))));
    }
    // Certificates that lead elsewhere are an answer.
    let elsewhere = Vendor::new().root().to_vec();
    let told = gateway.refute_with(&gateway.collateral, &elsewhere, machine, &good);
    assert!(matches!(told.await, Ok(Some(_))));
}

#[tokio::test]
async fn certificates_newer_than_the_receipt_prove_it() {
    let vendor = Vendor::dated("2026-12-01T00:00:00Z", "2099-01-01T00:00:00Z");
    let gateway = Gateway::of(vendor).await;
    let receipt = gateway.receipt(json!({ "served_at": 1_780_000_000 }));
    assert_eq!(gateway.refute(&gateway.machine, &receipt).await, None);
}

#[tokio::test]
async fn at_a_time_the_certificates_do_not_hold_a_receipt_stays_open_unless_it_is_wrong() {
    for (issued, until) in [
        ("2098-01-01T00:00:00Z", "2099-01-01T00:00:00Z"),
        ("2026-01-01T00:00:00Z", "2026-01-31T00:00:00Z"),
    ] {
        let gateway = Gateway::of(Vendor::dated(issued, until)).await;
        let (machine, address) = (&gateway.machine, &gateway.collateral);
        let good = gateway.receipt(json!({}));
        let open = gateway.refute_with(address, &gateway.root, machine, &good);
        let open = open.await;
        assert!(matches!(open, Err(ChannelError::Clock(_))), "{open:?}");

        let mut edited = good.clone();
        edited["receipt_id"] = "2".into();
        assert!(gateway.refute(machine, &edited).await.is_some());
        let elsewhere = Vendor::new().root().to_vec();
        let told = gateway.refute_with(address, &elsewhere, machine, &good);
        assert!(matches!(told.await, Ok(Some(_))));
    }
}
