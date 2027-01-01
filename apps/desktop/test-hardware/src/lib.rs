//! Machines for tests. Their evidence is recorded from real hardware, with
//! other contents, and signed again: by keys that lead to a root certificate
//! made for the test instead of the vendor's. A verifier that is given that
//! root makes all of its checks.

mod vendor;

use aci_protocol::identity::{
    attestation_statement, report_data, report_data_slot, workload_keyset_digest,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256, Sha384};

pub use vendor::Vendor;

const RUNTIME_EVENT: u32 = 0x0800_0001;
const APP_ID: [u8; 20] = [7; 20];
const IMAGE_HASH: [u8; 32] = [8; 32];
const KMS_CA: &str = "aa";

/// A machine that runs one program.
#[derive(Clone)]
pub struct Machine {
    vendor: Vendor,
    compose: String,
    events: Vec<(String, Vec<u8>)>,
}

impl Machine {
    pub fn running(vendor: &Vendor, compose: &str) -> Self {
        let kms = json!({ "name": "kms", "id": KMS_CA }).to_string();
        Self {
            vendor: vendor.clone(),
            compose: compose.into(),
            events: [
                ("app-id", APP_ID.into()),
                ("compose-hash", Sha256::digest(compose).to_vec()),
                ("os-image-hash", IMAGE_HASH.into()),
                ("key-provider", kms.into()),
                ("system-ready", Vec::new()),
            ]
            .map(|(name, payload)| (name.into(), payload))
            .into(),
        }
    }

    /// Writes another entry into its log.
    pub fn extend(&mut self, event: &str, payload: &[u8]) {
        self.events.push((event.into(), payload.into()));
    }

    /// Its release, as published: with the hash of each hostname's TLS key, or
    /// without any for a service that requests are sealed to.
    pub fn measurements(&self, tls: Option<Value>) -> Value {
        let register = |at: usize| hex::encode(&vendor::QUOTE[at..at + 48]);
        let mut release = json!({
            "schema": "sealed-service-measurements/v1",
            "release": "test",
            "app": { "compose_hash": hex::encode(Sha256::digest(&self.compose)), "app_id": hex::encode(APP_ID) },
            "kms": { "ca_public_key": KMS_CA },
            "os": {
                "image": "test", "image_hash": hex::encode(IMAGE_HASH),
                "mrtd": register(184), "rtmr0": register(376), "rtmr1": register(424), "rtmr2": register(472),
                "vcpus": 4, "memory_bytes": 1024,
            },
        });
        if let Some(tls) = tls {
            release["schema"] = "gateway-measurements/v2".into();
            release["tls"] = tls;
        }
        release
    }

    /// The quote of these 64 bytes.
    pub fn quote(&self, report_data: [u8; 64]) -> Vec<u8> {
        let rtmr3 = self
            .events
            .iter()
            .fold([0; 48], |register, (name, payload)| {
                let digest = Sha384::new()
                    .chain_update(RUNTIME_EVENT.to_le_bytes())
                    .chain_update(format!(":{name}:"))
                    .chain_update(payload)
                    .finalize();
                let next = Sha384::new().chain_update(register).chain_update(digest);
                next.finalize().into()
            });
        self.vendor.sign(rtmr3, report_data)
    }

    /// The `aci/1` report that binds this keyset to the nonce.
    pub fn report(&self, nonce: &str, keyset: Value) -> Value {
        let digest = workload_keyset_digest(&keyset).expect("a keyset");
        let statement = attestation_statement(&digest, Some(nonce)).expect("a nonce");
        let data = report_data(&statement);
        let events: Vec<_> = self
            .events
            .iter()
            .map(|(name, payload)| {
                json!({
                    "imr": 3, "event_type": RUNTIME_EVENT, "digest": "",
                    "event": name, "event_payload": hex::encode(payload),
                })
            })
            .collect();
        let vm = json!({
            "image": "test", "os_image_hash": hex::encode(IMAGE_HASH),
            "cpu_count": 4, "memory_size": 1024,
        });
        json!({
            "api_version": "aci/1",
            "workload_keyset_digest": digest,
            "attestation": {
                "tee_type": "tdx",
                "workload_keyset": keyset,
                "report_data": hex::encode(data),
                "source_provenance": { "repo_url": "https://example.com/test", "repo_commit": "00" },
                "evidence": {
                    "quote": hex::encode(self.quote(report_data_slot(data))),
                    "quote_report_data": hex::encode(report_data_slot(data)),
                    "event_log": json!(events).to_string(),
                    "vm_config": vm.to_string(),
                    "app_compose": self.compose,
                },
            },
            "service_capabilities": { "supported_e2ee_versions": [], "serving": "aggregator" },
        })
    }
}
