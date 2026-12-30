//! Published gateway releases, and whether a quoted machine is one of them.
//!
//! The compose hash names the code only as far as the system that measured it
//! can be believed. So a release is matched as a whole: application, key
//! service, OS image, boot registers, VM shape and TLS keys, all from one entry.
//! `@phala/aci-verifier` compares the same fields.

use std::collections::BTreeMap;

use aci_verify::dstack::{dstack_app_id, VerifiedEventLog};
use dcap_qvl::quote::Report;
use serde::Deserialize;
use serde_json::Value;

use super::quote::parse_quote_evidence;
use crate::aci::types::WorkloadKeyset;

/// One `measurements.json` of a gateway release
/// (`docs/gateway-measurements.md` of the gateway). The other `app` fields are
/// part of the compose, and no measurement carries `kms.k256_public_key`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GatewayRelease {
    name: String,
    machine: Machine,
    /// The hash of each hostname's TLS key.
    tls: BTreeMap<String, Sha256Hex>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
struct Sha256Hex(#[serde(with = "hex::serde")] [u8; 32]);

#[derive(Debug, thiserror::Error)]
pub enum GatewayReleaseError {
    #[error("not a gateway measurements file: {0}")]
    Form(#[from] serde_json::Error),
    #[error("unsupported gateway measurements schema {0:?}")]
    Schema(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Machine {
    app: App,
    kms: Kms,
    os: Os,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
struct App {
    #[serde(with = "hex::serde")]
    compose_hash: [u8; 32],
    #[serde(with = "hex::serde")]
    app_id: [u8; 20],
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
struct Kms {
    /// `root_key` in the v1 schema.
    #[serde(with = "hex::serde", alias = "root_key")]
    ca_public_key: Vec<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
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
        struct File {
            release: String,
            app: App,
            kms: Kms,
            os: Os,
            tls: BTreeMap<String, Sha256Hex>,
        }
        let Schema { schema } = serde_json::from_slice(measurements)?;
        if !["gateway-measurements/v1", "gateway-measurements/v2"].contains(&schema.as_str()) {
            return Err(GatewayReleaseError::Schema(schema));
        }
        let File {
            release,
            app,
            kms,
            os,
            tls,
        } = serde_json::from_slice(measurements)?;
        Ok(Self {
            name: release,
            machine: Machine { app, kms, os },
            tls,
        })
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    /// Whether the keyset holds this release's TLS key for each of its
    /// hostnames, and no other.
    fn serves(&self, keyset: &WorkloadKeyset) -> bool {
        !self.tls.is_empty()
            && self.tls.iter().all(|(host, listed)| {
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
        appraise_report, AppraisalInputs, ChannelEvidence, CheckId, CustodyEvidence, Outcome,
        QuoteSource,
    };

    // Public reports of both channels and the releases they ran, 2026-12-30.
    const STABLE: &str = include_str!("fixtures/releases/stable-report.json");
    const STABLE_NONCE: &str = "aab3bbd596761d0ec7fb2149bca301046509dfdcd07e852ffc835367d9002baf";
    const RAPID: &str = include_str!("fixtures/releases/rapid-report.json");
    const RAPID_NONCE: &str = "8d28b976beea4dd7b0150a2166312bee84fc2cda0ff392e03578a982356b46a0";
    const STABLE_RELEASE: &str = include_str!("fixtures/releases/gateway-stable-2026-12-24.json");
    const NEXT_STABLE: &str = include_str!("fixtures/releases/gateway-stable-2027-01-01.json");
    const RAPID_RELEASE: &str = include_str!("fixtures/releases/gateway-rapid-2026-12-29.json");

    fn release(json: &str) -> GatewayRelease {
        GatewayRelease::parse(json.as_bytes()).unwrap()
    }

    /// What the provenance check says of a report under these releases. The
    /// quote's signature is not under test: collateral expires.
    async fn provenance(
        report: &str,
        nonce: &str,
        releases: Option<&[GatewayRelease]>,
    ) -> Result<String, String> {
        let report: AttestationReport = serde_json::from_str(report).unwrap();
        let appraisal = appraise_report(AppraisalInputs {
            report: &report,
            nonce: Some(nonce),
            now_secs: 1_798_600_000,
            expiry_waived: false,
            quote: QuoteSource::Offline {
                reason: "not under test",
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
        let results = appraisal.await.unwrap().results;
        let binding = results.iter().find(|r| r.id == CheckId::Binding).unwrap();
        assert!(binding.passed(), "{}", binding.detail);
        let result = results.into_iter().find(|r| r.id == CheckId::Provenance);
        let result = result.unwrap();
        match result.outcome {
            Outcome::Pass => Ok(result.detail),
            _ => Err(result.detail),
        }
    }

    #[tokio::test]
    async fn both_live_channels_match_what_they_published() {
        let listed = [STABLE_RELEASE, NEXT_STABLE, RAPID_RELEASE].map(release);
        let stable = provenance(STABLE, STABLE_NONCE, Some(&listed)).await;
        assert!(stable
            .unwrap()
            .ends_with("those of gateway-stable-2026-12-24"));
        let rapid = provenance(RAPID, RAPID_NONCE, Some(&listed)).await;
        assert!(rapid
            .unwrap()
            .ends_with("those of gateway-rapid-2026-12-29"));
        assert!(provenance(STABLE, STABLE_NONCE, None).await.is_ok());
    }

    #[tokio::test]
    async fn a_release_that_is_not_listed_is_refused() {
        for listed in [vec![], vec![release(NEXT_STABLE), release(RAPID_RELEASE)]] {
            let refused = provenance(STABLE, STABLE_NONCE, Some(&listed)).await;
            assert!(refused
                .unwrap_err()
                .contains("not one of the accepted releases"));
        }
    }

    #[tokio::test]
    async fn a_genuine_quote_with_one_other_measurement_is_refused() {
        let good: Value = serde_json::from_str(STABLE_RELEASE).unwrap();
        let mut fields = vec![
            ("app", "app_id"),
            ("kms", "ca_public_key"),
            ("tls", "tee.redpill.ai"),
        ];
        for field in [
            "image",
            "image_hash",
            "mrtd",
            "rtmr0",
            "rtmr1",
            "rtmr2",
            "vcpus",
            "memory_bytes",
        ] {
            fields.push(("os", field));
        }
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
            let refused = provenance(STABLE, STABLE_NONCE, Some(&listed)).await;
            let named = if part == "tls" {
                "tls"
            } else {
                &format!("{part}.{field}")
            };
            let expected = format!("is that of gateway-stable-2026-12-24, but {named} is not");
            assert!(refused.unwrap_err().ends_with(&expected), "{field}");
        }
    }

    #[test]
    fn the_older_schema_is_read_and_an_unknown_one_is_not() {
        let v1 = include_str!("fixtures/releases/gateway-measurements-v1.json");
        assert!(!release(v1).machine.kms.ca_public_key.is_empty());
        let v3 = STABLE_RELEASE.replace("measurements/v2", "measurements/v3");
        let refused = GatewayRelease::parse(v3.as_bytes());
        assert!(matches!(refused, Err(GatewayReleaseError::Schema(_))));
    }
}
