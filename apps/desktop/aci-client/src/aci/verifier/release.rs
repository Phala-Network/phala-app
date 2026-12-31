//! Published gateway releases, and whether a quoted machine is one of them.
//!
//! The compose hash names the code only as far as the system that measured it
//! can be believed. So a release is matched as a whole: application, key
//! service, OS image, boot registers, VM shape and TLS keys, all from one entry.
//! A service that requests are sealed to has a sealing key in place of TLS keys.
//! `@phala/aci-verifier` compares the same fields.

use std::collections::BTreeMap;

use aci_verify::dstack::{dstack_app_id, VerifiedEventLog};
use hardware_check::dcap_qvl::quote::Report;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::quote::parse_quote_evidence;
use crate::aci::types::WorkloadKeyset;

/// One `measurements.json` of a gateway release
/// (`docs/gateway-measurements.md` of the gateway). The other `app` fields are
/// part of the compose, and no measurement carries `kms.k256_public_key`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GatewayRelease {
    name: String,
    machine: Machine,
    keys: Keys,
}

/// The keys by which a machine of the release is reached.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Keys {
    /// The hash of each hostname's TLS key.
    Tls(BTreeMap<String, Sha256Hex>),
    /// A service that requests are sealed to (`sealed-service-measurements/v1`)
    /// has no TLS key.
    Sealing,
    /// A computer for one owner (`computer-measurements/v1`) makes a TLS key for
    /// itself when it starts, so only its proof can name it.
    Fresh,
}

const SEALED_SERVICE: &str = "sealed-service-measurements/v1";
const COMPUTER: &str = "computer-measurements/v1";
/// The keyset's name for a key that requests are sealed to (OHTTP E2EE).
const SEALING_KEY: &str = "ohttp-mlkem768-x25519-hkdf-sha256-aes-256-gcm";

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
struct Sha256Hex(#[serde(with = "hex::serde")] [u8; 32]);

#[derive(Debug, thiserror::Error)]
pub enum GatewayReleaseError {
    #[error("not a gateway measurements file: {0}")]
    Form(#[from] serde_json::Error),
    #[error("unsupported gateway measurements schema {0:?}")]
    Schema(String),
    #[error("a gateway measurements file with an empty {0}")]
    Empty(&'static str),
    #[error("measurements of schema {0:?} cannot have TLS keys")]
    Tls(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Machine {
    app: App,
    kms: Kms,
    os: Os,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
struct App {
    #[serde(with = "hex::serde")]
    compose_hash: [u8; 32],
    #[serde(with = "hex::serde")]
    app_id: [u8; 20],
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
struct Kms {
    #[serde(with = "hex::serde")]
    ca_public_key: Vec<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
struct Os {
    image: String,
    #[serde(with = "hex::serde")]
    image_hash: [u8; 32],
    #[serde(with = "hex::serde")]
    mrtd: [u8; 48],
    #[serde(with = "hex::serde")]
    rtmr0: [u8; 48],
    #[serde(with = "hex::serde")]
    rtmr1: [u8; 48],
    #[serde(with = "hex::serde")]
    rtmr2: [u8; 48],
    vcpus: u64,
    memory_bytes: u64,
}

impl GatewayRelease {
    pub fn parse(measurements: &[u8]) -> Result<Self, GatewayReleaseError> {
        #[derive(Deserialize)]
        struct Schema {
            schema: String,
        }
        #[derive(Deserialize)]
        struct File<K> {
            release: String,
            app: App,
            kms: K,
            os: Os,
            tls: Option<BTreeMap<String, Sha256Hex>>,
        }
        #[derive(Deserialize)]
        struct KmsV1 {
            #[serde(with = "hex::serde")]
            root_key: Vec<u8>,
        }
        #[derive(Deserialize)]
        struct KmsV2 {
            #[serde(with = "hex::serde")]
            ca_public_key: Vec<u8>,
        }
        let Schema { schema } = serde_json::from_slice(measurements)?;
        let (name, app, ca_public_key, os, tls) = match schema.as_str() {
            "gateway-measurements/v1" => {
                let file: File<KmsV1> = serde_json::from_slice(measurements)?;
                (file.release, file.app, file.kms.root_key, file.os, file.tls)
            }
            "gateway-measurements/v2" | SEALED_SERVICE | COMPUTER => {
                let file: File<KmsV2> = serde_json::from_slice(measurements)?;
                let ca_public_key = file.kms.ca_public_key;
                (file.release, file.app, ca_public_key, file.os, file.tls)
            }
            _ => return Err(GatewayReleaseError::Schema(schema)),
        };
        let keys = match (schema.as_str(), tls) {
            (SEALED_SERVICE, None) => Keys::Sealing,
            (COMPUTER, None) => Keys::Fresh,
            (SEALED_SERVICE | COMPUTER, Some(_)) => return Err(GatewayReleaseError::Tls(schema)),
            (_, tls) => Keys::Tls(tls.unwrap_or_default()),
        };
        let no_tls = matches!(&keys, Keys::Tls(tls) if tls.is_empty());
        for (field, empty) in [
            ("release", name.is_empty()),
            ("kms", ca_public_key.is_empty()),
            ("tls", no_tls),
            ("os.image", os.image.is_empty()),
            ("os.vcpus", os.vcpus == 0),
            ("os.memory_bytes", os.memory_bytes == 0),
        ] {
            if empty {
                return Err(GatewayReleaseError::Empty(field));
            }
        }
        let kms = Kms { ca_public_key };
        Ok(Self {
            name,
            machine: Machine { app, kms, os },
            keys,
        })
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    /// Whether it is one of a service that requests are sealed to.
    pub fn is_sealed_service(&self) -> bool {
        self.keys == Keys::Sealing
    }

    /// Whether it is one of a computer for one owner.
    pub fn is_computer(&self) -> bool {
        self.keys == Keys::Fresh
    }

    /// All that is compared, as a `measurements.json`.
    pub fn to_measurements(&self) -> Value {
        let Machine { app, kms, os } = &self.machine;
        let mut file = json!({ "release": self.name, "app": app, "kms": kms, "os": os });
        file["schema"] = match &self.keys {
            Keys::Tls(tls) => {
                file["tls"] = json!(tls);
                "gateway-measurements/v2".into()
            }
            Keys::Sealing => SEALED_SERVICE.into(),
            Keys::Fresh => COMPUTER.into(),
        };
        file
    }

    /// Whether this release answers at a hostname.
    pub fn lists(&self, host: &str) -> bool {
        matches!(&self.keys, Keys::Tls(tls) if tls.contains_key(host))
    }

    /// Whether the keyset holds this release's TLS key for each of its
    /// hostnames, and no other. That of a sealed service holds a sealing key
    /// and no TLS key, and that of a computer one TLS key for any name and no
    /// other key. So no two kinds match each other: a gateway's key has a name.
    fn serves(&self, keyset: &WorkloadKeyset) -> bool {
        let sealing = &keyset.e2ee_public_keys;
        let tls = match &self.keys {
            Keys::Tls(tls) => tls,
            Keys::Sealing => {
                let mut keys = sealing.iter();
                return keyset.tls_public_keys.is_empty()
                    && keys.any(|key| key.algo == SEALING_KEY);
            }
            Keys::Fresh => {
                let one = matches!(&keyset.tls_public_keys[..], [key] if key.domain.is_none());
                return one && sealing.is_empty() && keyset.receipt_signing_keys.is_empty();
            }
        };
        tls.iter().all(|(host, listed)| {
            let keys = keyset.tls_keys_for_host(host);
            let listed = hex::encode(listed.0);
            !keys.is_empty()
                && keys
                    .iter()
                    .all(|key| key.spki_sha256_hex.eq_ignore_ascii_case(&listed))
        })
    }
}

/// The one of `releases` that this quoted machine is, whole. `events` was
/// replayed to the quote, `compose_hash` was read from it, and the quote binds
/// `keyset`.
pub(super) fn matching_release<'a>(
    releases: &'a [GatewayRelease],
    evidence: &Value,
    keyset: &WorkloadKeyset,
    events: &VerifiedEventLog,
    compose_hash: &str,
) -> Result<&'a GatewayRelease, String> {
    let machine = Machine::measured(evidence, events, compose_hash)?;
    if let Some(release) = releases
        .iter()
        .find(|release| release.machine == machine && release.serves(keyset))
    {
        return Ok(release);
    }
    let same_app = releases
        .iter()
        .find(|release| release.machine.app.compose_hash == machine.app.compose_hash);
    Err(match same_app {
        None => format!("compose-hash={compose_hash} is not one of the accepted releases"),
        Some(release) => format!(
            "compose-hash={compose_hash} is that of {}, but {} is not",
            release.name,
            machine.difference(&release.machine)
        ),
    })
}

impl Machine {
    fn measured(
        evidence: &Value,
        events: &VerifiedEventLog,
        compose_hash: &str,
    ) -> Result<Self, String> {
        let (_, quote) = parse_quote_evidence(evidence).map_err(|e| e.to_string())?;
        let Report::TD10(quoted) = &quote.report else {
            return Err("boot measurements need a TDX v4 quote".into());
        };
        if quote.header.version != 4 {
            return Err("boot measurements need a TDX v4 quote".into());
        }
        let mut compose = [0; 32];
        hex::decode_to_slice(compose_hash, &mut compose)
            .map_err(|_| "the compose hash is not 32 bytes of hex")?;
        let vm: Value = match evidence.get("vm_config") {
            Some(Value::String(vm)) => {
                serde_json::from_str(vm).map_err(|_| "vm_config is not JSON")?
            }
            Some(vm @ Value::Object(_)) => vm.clone(),
            _ => return Err("missing dstack vm_config evidence".into()),
        };
        // The host states these. The image hash and RTMR0 are the proof.
        let shape = |field: &str| {
            vm[field]
                .as_u64()
                .ok_or_else(|| format!("vm_config has no {field}"))
        };
        let image_hash: [u8; 32] = boot_event(events, "os-image-hash")?
            .try_into()
            .map_err(|_| "the os-image-hash event must contain 32 bytes")?;
        let stated = vm["os_image_hash"].as_str().unwrap_or_default();
        if !stated.eq_ignore_ascii_case(&hex::encode(image_hash)) {
            return Err("vm_config names another OS image than was measured".into());
        }
        Ok(Self {
            app: App {
                compose_hash: compose,
                app_id: dstack_app_id(events)?
                    .try_into()
                    .map_err(|_| "the app-id event must contain 20 bytes")?,
            },
            kms: Kms {
                ca_public_key: key_service(boot_event(events, "key-provider")?)?,
            },
            os: Os {
                image: vm["image"].as_str().unwrap_or_default().into(),
                image_hash,
                mrtd: quoted.mr_td,
                rtmr0: quoted.rt_mr0,
                rtmr1: quoted.rt_mr1,
                rtmr2: quoted.rt_mr2,
                vcpus: shape("cpu_count")?,
                memory_bytes: shape("memory_size")?,
            },
        })
    }

    /// The first field in which this machine is not the other.
    fn difference(&self, other: &Self) -> &'static str {
        let (os, listed) = (&self.os, &other.os);
        [
            ("app.app_id", self.app == other.app),
            ("kms.ca_public_key", self.kms == other.kms),
            ("os.image", os.image == listed.image),
            ("os.image_hash", os.image_hash == listed.image_hash),
            ("os.mrtd", os.mrtd == listed.mrtd),
            ("os.rtmr0", os.rtmr0 == listed.rtmr0),
            ("os.rtmr1", os.rtmr1 == listed.rtmr1),
            ("os.rtmr2", os.rtmr2 == listed.rtmr2),
            ("os.vcpus", os.vcpus == listed.vcpus),
            ("os.memory_bytes", os.memory_bytes == listed.memory_bytes),
        ]
        .into_iter()
        .find_map(|(field, same)| (!same).then_some(field))
        .unwrap_or("tls")
    }
}

fn boot_event<'a>(events: &'a VerifiedEventLog, name: &str) -> Result<&'a [u8], String> {
    events
        .boot_events()
        .ok_or("verified event log has no system-ready event")?
        .find(|event| event.event == name)
        .map(|event| event.event_payload.as_slice())
        .ok_or_else(|| format!("verified event log carries no {name} event"))
}

/// The CA key of the KMS that released the keys of this machine. Another key
/// service would know them.
fn key_service(event: &[u8]) -> Result<Vec<u8>, String> {
    #[derive(Deserialize)]
    struct KeyProvider {
        name: String,
        id: String,
    }
    let provider: KeyProvider =
        serde_json::from_slice(event).map_err(|_| "the key-provider event is not understood")?;
    if provider.name != "kms" {
        return Err(format!(
            "the key provider is {:?}, not a KMS",
            provider.name
        ));
    }
    hex::decode(provider.id).map_err(|_| "the KMS CA key is not hex".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::aci::types::AttestationReport;
    use crate::aci::verifier::{
        appraise_report, AppraisalInputs, ChannelEvidence, CheckId, CheckResult, CustodyEvidence,
        Outcome, QuoteSource,
    };
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use std::sync::Arc;

    // The gateway's own fixture: a report of its Stable channel, and the
    // vendor's collateral of that moment.
    const RECORDED: &str = include_str!("fixtures/releases/gateway_attestation.json");
    const STABLE_RELEASE: &str = include_str!("fixtures/releases/gateway-stable-2026-12-24.json");
    const NEXT_STABLE: &str = include_str!("fixtures/releases/gateway-stable-2027-01-01.json");
    // A public report of the Rapid channel and the release it ran.
    const RAPID: &str = include_str!("fixtures/releases/rapid-report.json");
    const RAPID_NONCE: &str = "8d28b976beea4dd7b0150a2166312bee84fc2cda0ff392e03578a982356b46a0";
    const RAPID_RELEASE: &str = include_str!("fixtures/releases/gateway-rapid-2026-12-29.json");
    const RECORDED_AT: u64 = 1_798_624_742;

    fn release(json: &str) -> GatewayRelease {
        GatewayRelease::parse(json.as_bytes()).unwrap()
    }

    fn recorded() -> (Value, String) {
        let mut recorded: Value = serde_json::from_str(RECORDED).unwrap();
        let nonce = recorded["nonce"].as_str().unwrap().into();
        (recorded["report"].take(), nonce)
    }

    /// Serves the recorded collateral, and returns its address.
    async fn vendor() -> String {
        #[derive(Clone, Deserialize)]
        struct Saved {
            url: String,
            headers: BTreeMap<String, String>,
            body_base64: String,
        }
        #[derive(Deserialize)]
        struct Recorded {
            pccs_responses: Vec<Saved>,
        }
        let Recorded { pccs_responses } = serde_json::from_str(RECORDED).unwrap();
        let saved = Arc::new(pccs_responses);
        let router = axum::Router::new().fallback(move |uri: axum::http::Uri| async move {
            // Each path was asked once; the query depends on the library.
            let saved = saved.iter().find(|saved| saved.url.contains(uri.path()));
            let saved = saved.expect("recorded").clone();
            let mut response = axum::http::Response::builder();
            for (name, value) in saved.headers {
                response = response.header(name, value);
            }
            let body = STANDARD.decode(saved.body_base64).unwrap();
            response.body(axum::body::Body::from(body)).unwrap()
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, router).await });
        format!("http://{address}")
    }

    /// All checks of a report. None for `vendor` leaves the quote's signature out.
    async fn checks(
        report: &Value,
        nonce: &str,
        releases: Option<&[GatewayRelease]>,
        vendor: Option<&str>,
    ) -> Vec<CheckResult> {
        let report: AttestationReport = serde_json::from_value(report.clone()).unwrap();
        let appraisal = appraise_report(AppraisalInputs {
            report: &report,
            nonce: Some(nonce),
            now_secs: RECORDED_AT,
            expiry_waived: false,
            quote: match vendor {
                Some(pccs_url) => QuoteSource::Online { pccs_url },
                None => QuoteSource::Offline {
                    reason: "not under test",
                },
            },
            accepted_composes: &[],
            accepted_releases: releases,
            custody: CustodyEvidence::NotConfigured {
                reason: "not under test",
            },
            channel: ChannelEvidence::Unobservable {
                reason: "not under test",
            },
            explain: false,
        });
        appraisal.await.unwrap().results
    }

    /// What the provenance check says. No evidence may be left out in silence.
    fn provenance(results: Vec<CheckResult>) -> Result<String, String> {
        let result = results.into_iter().find(|r| r.id == CheckId::Provenance);
        let result = result.unwrap();
        match result.outcome {
            Outcome::Pass => Ok(result.detail),
            Outcome::Failed(_) => Err(result.detail),
            Outcome::Unevaluable(_) => panic!("skipped: {}", result.detail),
        }
    }

    #[tokio::test]
    async fn both_channels_match_what_they_published() {
        let listed = [STABLE_RELEASE, NEXT_STABLE, RAPID_RELEASE].map(release);
        let (report, nonce) = recorded();
        let results = checks(&report, &nonce, Some(&listed), Some(&vendor().await)).await;
        for result in &results[..4] {
            assert!(result.passed(), "{}", result.detail);
        }
        let stable = provenance(results).unwrap();
        assert!(stable.ends_with("those of gateway-stable-2026-12-24"));
        let rapid = serde_json::from_str(RAPID).unwrap();
        let rapid = provenance(checks(&rapid, RAPID_NONCE, Some(&listed), None).await);
        assert!(rapid
            .unwrap()
            .ends_with("those of gateway-rapid-2026-12-29"));
        assert!(provenance(checks(&report, &nonce, None, None).await).is_ok());
    }

    #[tokio::test]
    async fn only_the_nonce_is_wrong() {
        let (report, _) = recorded();
        let listed = [release(STABLE_RELEASE)];
        let other = "ab".repeat(32);
        let results = checks(&report, &other, Some(&listed), Some(&vendor().await)).await;
        let failed = |id| results.iter().any(|r| r.id == id && !r.passed());
        assert!(!failed(CheckId::Quote));
        assert!(failed(CheckId::Binding));
        let keyset = &report["attestation"]["workload_keyset"];
        assert!(keyset["not_after"].as_u64().unwrap() > RECORDED_AT);
    }

    #[tokio::test]
    async fn a_release_that_is_not_listed_is_refused() {
        let (report, nonce) = recorded();
        for listed in [vec![], vec![release(NEXT_STABLE), release(RAPID_RELEASE)]] {
            let refused = provenance(checks(&report, &nonce, Some(&listed), None).await);
            assert!(refused
                .unwrap_err()
                .contains("not one of the accepted releases"));
        }
    }

    #[tokio::test]
    async fn a_genuine_quote_with_one_other_measurement_is_refused() {
        let (report, nonce) = recorded();
        let good: Value = serde_json::from_str(STABLE_RELEASE).unwrap();
        let fields = [
            ("app", "app_id"),
            ("kms", "ca_public_key"),
            ("tls", "tee.redpill.ai"),
            ("os", "image"),
            ("os", "image_hash"),
            ("os", "mrtd"),
            ("os", "rtmr0"),
            ("os", "rtmr1"),
            ("os", "rtmr2"),
            ("os", "vcpus"),
            ("os", "memory_bytes"),
        ];
        for (part, field) in fields {
            let mut other = good.clone();
            let value = &mut other[part][field];
            *value = match value.as_str() {
                Some(hex) if hex.starts_with('0') => format!("1{}", &hex[1..]).into(),
                Some(hex) => format!("0{}", &hex[1..]).into(),
                None => (value.as_u64().unwrap() * 2).into(),
            };
            // An entry with the right OS does not make up for it.
            let listed = [release(&other.to_string()), release(NEXT_STABLE)];
            let refused = provenance(checks(&report, &nonce, Some(&listed), None).await);
            let named = if part == "tls" {
                "tls"
            } else {
                &format!("{part}.{field}")
            };
            let expected = format!("is that of gateway-stable-2026-12-24, but {named} is not");
            assert!(refused.unwrap_err().ends_with(&expected), "{field}");
        }
    }

    #[tokio::test]
    async fn every_listed_hostname_needs_its_key_and_no_other() {
        let (report, nonce) = recorded();
        let mut listed: Value = serde_json::from_str(STABLE_RELEASE).unwrap();
        listed["tls"]["other.example"] = "11".repeat(32).into();
        let listed = [release(&listed.to_string())];
        assert!(provenance(checks(&report, &nonce, Some(&listed), None).await).is_err());
        // A key without a hostname is one of every hostname.
        let keyset = &report["attestation"]["workload_keyset"];
        let mut keyset: WorkloadKeyset = serde_json::from_value(keyset.clone()).unwrap();
        let stable = release(STABLE_RELEASE);
        assert!(stable.serves(&keyset));
        let mut other = keyset.tls_public_keys[0].clone();
        other.domain = None;
        other.spki_sha256_hex = "11".repeat(32);
        keyset.tls_public_keys.push(other);
        assert!(!stable.serves(&keyset));
    }

    #[tokio::test]
    async fn a_sealed_service_and_a_gateway_never_match_each_other() {
        let gateway: Value = serde_json::from_str(STABLE_RELEASE).unwrap();
        let mut entry = gateway.clone();
        entry["schema"] = "sealed-service-measurements/v1".into();
        assert!(GatewayRelease::parse(entry.to_string().as_bytes()).is_err());
        entry["tls"] = serde_json::json!({});
        assert!(GatewayRelease::parse(entry.to_string().as_bytes()).is_err());
        entry.as_object_mut().unwrap().remove("tls");
        let service = release(&entry.to_string());
        assert!(!service.lists("tee.redpill.ai"));
        for release in [&service, &release(STABLE_RELEASE)] {
            let file = release.to_measurements().to_string();
            assert_eq!(&GatewayRelease::parse(file.as_bytes()).unwrap(), release);
        }

        let (report, nonce) = recorded();
        let listed = [service.clone()];
        let refused = provenance(checks(&report, &nonce, Some(&listed), None).await);
        assert!(refused.unwrap_err().ends_with("but tls is not"));

        let keyset = &report["attestation"]["workload_keyset"];
        let sealing =
            serde_json::json!([{ "key_id": "k", "algo": SEALING_KEY, "public_key": "ab" }]);
        let keyset = |tls: &Value, sealing: &Value| {
            let mut keyset = keyset.clone();
            keyset["tls_public_keys"] = tls.clone();
            keyset["e2ee_public_keys"] = sealing.clone();
            serde_json::from_value::<WorkloadKeyset>(keyset).unwrap()
        };
        let (tls, none) = (&keyset_tls(&report), &serde_json::json!([]));
        assert!(service.serves(&keyset(none, &sealing)));
        assert!(!service.serves(&keyset(tls, &sealing)));
        assert!(!service.serves(&keyset(none, none)));
        let other = serde_json::json!([{ "key_id": "k", "algo": "other", "public_key": "ab" }]);
        assert!(!service.serves(&keyset(none, &other)));
        assert!(!release(STABLE_RELEASE).serves(&keyset(none, &sealing)));
    }

    #[test]
    fn a_computer_matches_nothing_else() {
        let mut entry: Value = serde_json::from_str(STABLE_RELEASE).unwrap();
        entry["schema"] = COMPUTER.into();
        assert!(GatewayRelease::parse(entry.to_string().as_bytes()).is_err());
        entry.as_object_mut().unwrap().remove("tls");
        let computer = release(&entry.to_string());
        entry["schema"] = SEALED_SERVICE.into();
        let service = release(&entry.to_string());
        let gateway = release(STABLE_RELEASE);
        assert!(computer.is_computer() && !computer.is_sealed_service());
        assert!(!service.is_computer() && !gateway.is_computer());
        let file = computer.to_measurements().to_string();
        assert_eq!(release(&file), computer);

        let (report, _) = recorded();
        let listed = keyset_tls(&report);
        let mut fresh = serde_json::json!([listed[0]]);
        fresh[0].as_object_mut().unwrap().remove("domain");
        let two = serde_json::json!([fresh[0], fresh[0]]);
        let key = serde_json::json!([{ "key_id": "k", "algo": SEALING_KEY, "public_key": "ab" }]);
        let none = serde_json::json!([]);
        let keyset = |tls: &Value, sealing: &Value, receipts: &Value| {
            let mut keyset = report["attestation"]["workload_keyset"].clone();
            keyset["tls_public_keys"] = tls.clone();
            keyset["e2ee_public_keys"] = sealing.clone();
            keyset["receipt_signing_keys"] = receipts.clone();
            serde_json::from_value::<WorkloadKeyset>(keyset).unwrap()
        };
        let own = keyset(&fresh, &none, &none);
        assert!(computer.serves(&own));
        assert!(!service.serves(&own) && !gateway.serves(&own));
        for other in [
            keyset(&none, &none, &none),
            keyset(&two, &none, &none),
            keyset(&listed, &none, &none),
            keyset(&fresh, &key, &none),
            keyset(&fresh, &none, &key),
        ] {
            assert!(!computer.serves(&other));
        }
    }

    fn keyset_tls(report: &Value) -> Value {
        report["attestation"]["workload_keyset"]["tls_public_keys"].clone()
    }

    /// With a release to match, evidence that is missing is a refusal, whether
    /// or not the quote's signature is checked.
    #[tokio::test]
    async fn missing_evidence_is_refused_in_every_mode() {
        let (report, nonce) = recorded();
        let vendor = vendor().await;
        let listed = [release(STABLE_RELEASE)];
        let evidence = |report: &mut Value, edit: &dyn Fn(&mut Value)| {
            edit(&mut report["attestation"]["evidence"]);
        };
        let mut cases = Vec::new();
        for field in ["quote", "event_log", "app_compose", "vm_config"] {
            let mut report = report.clone();
            evidence(&mut report, &|evidence| {
                evidence.as_object_mut().unwrap().remove(field).unwrap();
            });
            cases.push((field, report));
        }
        for field in ["os_image_hash", "image", "cpu_count", "memory_size"] {
            let mut report = report.clone();
            evidence(&mut report, &|evidence| {
                let vm = evidence["vm_config"].as_str().unwrap();
                let mut vm: Value = serde_json::from_str(vm).unwrap();
                vm.as_object_mut().unwrap().remove(field).unwrap();
                evidence["vm_config"] = vm.to_string().into();
            });
            cases.push((field, report));
        }
        for name in [
            "app-id",
            "compose-hash",
            "os-image-hash",
            "key-provider",
            "system-ready",
        ] {
            let mut report = report.clone();
            evidence(&mut report, &|evidence| {
                let log = evidence["event_log"].as_str().unwrap();
                let mut log: Vec<Value> = serde_json::from_str(log).unwrap();
                let all = log.len();
                log.retain(|event| event["event"] != name);
                assert_eq!(log.len(), all - 1);
                evidence["event_log"] = serde_json::to_string(&log).unwrap().into();
            });
            cases.push((name, report));
        }
        for (missing, report) in cases {
            for vendor in [None, Some(vendor.as_str())] {
                let checked = checks(&report, &nonce, Some(&listed), vendor).await;
                assert!(provenance(checked).is_err(), "{missing}");
            }
        }
    }

    #[test]
    fn the_key_service_must_be_a_kms() {
        let good = br#"{"name":"kms","id":"AB"}"#;
        assert_eq!(key_service(good), Ok(vec![0xab]));
        for other in [
            r#"{"name":"local-sgx","id":"ab"}"#,
            r#"{"name":"kms"}"#,
            "{",
            "",
        ] {
            assert!(key_service(other.as_bytes()).is_err(), "{other}");
        }
    }

    #[test]
    fn a_malformed_entry_is_not_read() {
        let v1 = include_str!("fixtures/releases/gateway-measurements-v1.json");
        assert!(!release(v1).machine.kms.ca_public_key.is_empty());
        let mixed = v1.replace("measurements/v1", "measurements/v2");
        assert!(GatewayRelease::parse(mixed.as_bytes()).is_err());
        let v3 = STABLE_RELEASE.replace("measurements/v2", "measurements/v3");
        let refused = GatewayRelease::parse(v3.as_bytes());
        assert!(matches!(refused, Err(GatewayReleaseError::Schema(_))));
        let good: Value = serde_json::from_str(STABLE_RELEASE).unwrap();
        for (pointer, wrong) in [
            ("/tls", serde_json::json!({})),
            ("/kms/ca_public_key", "".into()),
            ("/app/app_id", "ab".into()),
            ("/os/mrtd", "ab".into()),
            ("/os/rtmr0", Value::Null),
            ("/os/vcpus", 0.into()),
        ] {
            let mut entry = good.clone();
            *entry.pointer_mut(pointer).unwrap() = wrong;
            let refused = GatewayRelease::parse(entry.to_string().as_bytes());
            assert!(refused.is_err(), "{pointer}");
        }
    }
}
