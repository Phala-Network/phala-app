//! A machine without hardware: a recorded TDX quote in which the measured
//! values are replaced. Everything about it can be checked but its signature.

use std::sync::{Arc, Mutex};

use aci_client::aci::identity::{
    attestation_statement, report_data, report_data_slot, workload_keyset_digest,
};
use axum::{Json, Router, extract::State, routing::post};
use serde::Serialize;
use serde_bytes::ByteBuf;
use serde_json::{Value, json};
use sha2::{Digest, Sha256, Sha384};
use tokio::net::UnixListener;
use uuid::Uuid;

const QUOTE: &[u8] = include_bytes!(
    "../../../../apps/desktop/aci-client/src/aci/verifier/fixtures/tdx-lite-v1.quote"
);
const RUNTIME_EVENT: u32 = 0x0800_0001;

#[derive(Clone)]
pub struct Machine {
    compose: String,
    events: Vec<Event>,
    quote: Vec<u8>,
    edited: bool,
}

#[derive(Clone, Serialize)]
struct Event {
    imr: u32,
    event_type: u32,
    digest: ByteBuf,
    event: String,
    event_payload: ByteBuf,
}

impl Machine {
    pub fn running(compose: &str) -> Self {
        let kms = json!({ "name": "kms", "id": "aa" }).to_string();
        let compose_hash = Sha256::digest(compose);
        let events = [
            ("app-id", &[7; 20][..]),
            ("compose-hash", &compose_hash[..]),
            ("os-image-hash", &[8; 32]),
            ("key-provider", kms.as_bytes()),
            ("system-ready", &[]),
        ];
        Self {
            compose: compose.into(),
            quote: QUOTE.to_vec(),
            edited: false,
            events: events
                .into_iter()
                .map(|(name, payload)| Event {
                    imr: 3,
                    event_type: RUNTIME_EVENT,
                    digest: ByteBuf::new(),
                    event: name.into(),
                    event_payload: ByteBuf::from(payload),
                })
                .collect(),
        }
    }

    /// The same program on another operating system.
    pub fn with_other_boot(mut self) -> Self {
        self.quote[472] ^= 1;
        self
    }

    /// Its log names another program than its quote does.
    pub fn with_edited_log(mut self) -> Self {
        self.edited = true;
        self
    }

    /// Writes another entry into its log.
    pub fn extend(&mut self, event: &str, payload: &[u8]) {
        self.events.push(Event {
            imr: 3,
            event_type: RUNTIME_EVENT,
            digest: ByteBuf::new(),
            event: event.into(),
            event_payload: ByteBuf::from(payload),
        });
    }

    pub fn compose(&self) -> &str {
        &self.compose
    }

    /// The same for a computer, whose TLS key nobody knows before.
    pub fn computer_measurements(&self) -> Value {
        let mut measured = self.measurements("00");
        measured["schema"] = "computer-measurements/v1".into();
        measured.as_object_mut().unwrap().remove("tls");
        measured
    }

    /// Its `measurements.json`, as a release with this TLS key would publish it.
    pub fn measurements(&self, key: &str) -> Value {
        let register = |at: usize| hex::encode(&QUOTE[at..at + 48]);
        json!({
            "schema": "gateway-measurements/v2",
            "release": "stand-in",
            "tls": { "127.0.0.1": key },
            "app": { "compose_hash": hex::encode(Sha256::digest(&self.compose)), "app_id": hex::encode([7; 20]) },
            "kms": { "ca_public_key": "aa" },
            "os": {
                "image": "stand-in", "image_hash": hex::encode([8; 32]),
                "mrtd": register(184), "rtmr0": register(376), "rtmr1": register(424), "rtmr2": register(472),
                "vcpus": 4, "memory_bytes": 1024,
            },
        })
    }

    fn quote(&self, report_data: [u8; 64]) -> Vec<u8> {
        let mut rtmr3 = [0; 48];
        for event in &self.events {
            let digest = Sha384::new()
                .chain_update(event.event_type.to_le_bytes())
                .chain_update(format!(":{}:", event.event))
                .chain_update(&event.event_payload)
                .finalize();
            rtmr3 = Sha384::new()
                .chain_update(rtmr3)
                .chain_update(digest)
                .finalize()
                .into();
        }
        if self.edited {
            rtmr3[0] ^= 1;
        }
        let mut quote = self.quote.clone();
        quote[520..568].copy_from_slice(&rtmr3);
        quote[568..632].copy_from_slice(&report_data);
        quote
    }

    fn vm_config() -> String {
        json!({
            "image": "stand-in",
            "os_image_hash": hex::encode([8; 32]),
            "cpu_count": 4,
            "memory_size": 1024,
        })
        .to_string()
    }

    /// What dstack's `Attest` returns.
    pub fn attestation(&self, report_data: [u8; 64]) -> Vec<u8> {
        #[derive(Serialize)]
        struct Kind<T> {
            kind: &'static str,
            data: T,
        }
        #[derive(Serialize)]
        struct Tdx<'a> {
            quote: ByteBuf,
            event_log: &'a [Event],
        }
        #[derive(Serialize)]
        struct Dstack {
            report_data: ByteBuf,
            config: String,
        }
        #[derive(Serialize)]
        struct Attestation<'a> {
            version: u64,
            platform: Kind<Tdx<'a>>,
            stack: Kind<Dstack>,
        }
        rmp_serde::to_vec_named(&Attestation {
            version: 1,
            platform: Kind {
                kind: "tdx",
                data: Tdx {
                    quote: ByteBuf::from(self.quote(report_data)),
                    event_log: &self.events,
                },
            },
            stack: Kind {
                kind: "dstack",
                data: Dstack {
                    report_data: ByteBuf::from(report_data),
                    config: Self::vm_config(),
                },
            },
        })
        .unwrap()
    }

    /// The report of a gateway on this machine whose TLS key has this hash.
    pub fn report(&self, nonce: &str, spki: &str, not_after: u64) -> Value {
        let keyset = json!({
            "subject": null,
            "not_after": not_after,
            "receipt_signing_keys": [],
            "e2ee_public_keys": [],
            "tls_public_keys": [{ "spki_sha256": spki }],
        });
        let digest = workload_keyset_digest(&keyset).unwrap();
        let data = report_data(&attestation_statement(&digest, Some(nonce)).unwrap());
        let events: Vec<_> = self
            .events
            .iter()
            .map(|event| {
                json!({
                    "imr": event.imr,
                    "event_type": event.event_type,
                    "digest": "",
                    "event": event.event,
                    "event_payload": hex::encode(&event.event_payload),
                })
            })
            .collect();
        json!({
            "api_version": "aci/1",
            "workload_keyset_digest": digest,
            "attestation": {
                "tee_type": "tdx",
                "workload_keyset": keyset,
                "report_data": hex::encode(data),
                "source_provenance": { "repo_url": "https://example.com/gateway", "repo_commit": "00" },
                "evidence": {
                    "quote": hex::encode(self.quote(report_data_slot(data))),
                    "quote_report_data": hex::encode(report_data_slot(data)),
                    "event_log": json!(events).to_string(),
                    "vm_config": Self::vm_config(),
                    "app_compose": self.compose,
                },
            },
            "service_capabilities": { "supported_e2ee_versions": [], "serving": "aggregator" },
        })
    }

    /// Starts its guest agent, and returns the socket.
    pub fn guest(self) -> String {
        let path = std::env::temp_dir().join(format!("{}.sock", Uuid::new_v4()));
        self.guest_at(&path);
        path.to_str().unwrap().into()
    }

    pub fn guest_at(self, path: &std::path::Path) {
        type Shared = State<Arc<Mutex<Machine>>>;
        let listener = UnixListener::bind(path).unwrap();
        let info = async |State(machine): Shared| {
            Json(json!({ "app_compose": machine.lock().unwrap().compose }))
        };
        let attest = async |State(machine): Shared, Json(question): Json<Value>| {
            let mut data = [0; 64];
            hex::decode_to_slice(question["report_data"].as_str().unwrap(), &mut data).unwrap();
            let attestation = machine.lock().unwrap().attestation(data);
            Json(json!({ "attestation": hex::encode(attestation) }))
        };
        // Stands for a program of the machine itself.
        let extend = async |State(machine): Shared, Json(entry): Json<Value>| {
            let payload = hex::decode(entry["payload"].as_str().unwrap()).unwrap();
            let mut machine = machine.lock().unwrap();
            machine.extend(entry["event"].as_str().unwrap(), &payload);
        };
        let agent = Router::new()
            .route("/v1/Info", post(info))
            .route("/v1/Attest", post(attest))
            .route("/stand-in/extend", post(extend))
            .with_state(Arc::new(Mutex::new(self)));
        tokio::spawn(async move { axum::serve(listener, agent).await });
    }
}
