//! The hardware this instance runs on, asked through the dstack guest agent.

use std::time::Duration;

use aci_client::aci::verifier::DstackEventLog;
use hardware_check::dcap_qvl::quote::{Quote, Report};
use reqwest::Client;
use serde::{
    Deserialize,
    de::{DeserializeOwned, IgnoredAny},
};
use serde_bytes::ByteBuf;
use serde_json::{Value, json};

use crate::gateway::read;

const TIME: Duration = Duration::from_secs(15);
const ANSWER_LIMIT: usize = 16 * 1024 * 1024;

#[derive(Debug, thiserror::Error)]
pub enum GuestError {
    #[error("the guest agent did not answer")]
    Unreachable,
    #[error("the guest agent's attestation is not one of a TDX machine")]
    Form,
    #[error("the quote is not about what was asked")]
    OtherData,
}

pub struct Guest {
    agent: Client,
    /// What was measured at boot. It does not change.
    compose: String,
}

/// The part of dstack's versioned attestation (MessagePack) that is served.
#[derive(Deserialize)]
struct Attestation {
    version: u64,
    platform: Platform,
    stack: Stack,
}

#[derive(Deserialize)]
#[serde(tag = "kind", content = "data", rename_all = "kebab-case")]
enum Platform {
    Tdx {
        quote: ByteBuf,
        event_log: Vec<GuestEvent>,
    },
    GcpTdx(IgnoredAny),
    SevSnp(IgnoredAny),
    NitroEnclave(IgnoredAny),
    AwsNitroTpm(IgnoredAny),
}

#[derive(Deserialize)]
#[serde(tag = "kind", content = "data", rename_all = "kebab-case")]
enum Stack {
    Dstack {
        report_data: ByteBuf,
        config: String,
    },
}

#[derive(Deserialize)]
struct GuestEvent {
    imr: u32,
    event_type: u32,
    #[serde(default)]
    digest: ByteBuf,
    event: String,
    event_payload: ByteBuf,
    version: Option<u32>,
    preimage: Option<String>,
}

impl Guest {
    /// The guest agent at this Unix socket (`dstack.guest.v1`).
    pub async fn connect(socket: &str) -> Result<Self, GuestError> {
        #[derive(Deserialize)]
        struct Info {
            app_compose: String,
        }
        let agent = Client::builder()
            .unix_socket(socket)
            .timeout(TIME)
            .build()
            .map_err(|_| GuestError::Unreachable)?;
        let Info { app_compose } = ask(&agent, "Info", json!({})).await?;
        Ok(Self {
            agent,
            compose: app_compose,
        })
    }

    /// Evidence of this machine and what it runs, over 64 bytes of our choice.
    pub async fn evidence(&self, report_data: [u8; 64]) -> Result<Value, GuestError> {
        #[derive(Deserialize)]
        struct Attest {
            #[serde(with = "hex::serde")]
            attestation: Vec<u8>,
        }
        let question = json!({ "report_data": hex::encode(report_data) });
        let Attest { attestation } = ask(&self.agent, "Attest", question).await?;
        let mut evidence = evidence(&attestation, report_data)?;
        evidence["app_compose"] = self.compose.as_str().into();
        Ok(evidence)
    }
}

async fn ask<T: DeserializeOwned>(
    agent: &Client,
    method: &str,
    question: Value,
) -> Result<T, GuestError> {
    let answer = agent
        .post(format!("http://dstack/v1/{method}"))
        .json(&question)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|_| GuestError::Unreachable)?;
    let answer = read(answer, ANSWER_LIMIT).await;
    let answer = answer.map_err(|_| GuestError::Unreachable)?;
    serde_json::from_slice(&answer).map_err(|_| GuestError::Form)
}

/// What a machine's own attestation is as evidence in a report, if it is about these
/// 64 bytes. It proves nothing before that is appraised.
pub fn evidence(attestation: &[u8], asked: [u8; 64]) -> Result<Value, GuestError> {
    let form = |_| GuestError::Form;
    let attestation: Attestation = rmp_serde::from_slice(attestation).map_err(form)?;
    let (
        1,
        Platform::Tdx { quote, event_log },
        Stack::Dstack {
            report_data,
            config,
        },
    ) = (attestation.version, attestation.platform, attestation.stack)
    else {
        return Err(GuestError::Form);
    };
    let quoted = match Quote::parse(&quote).map_err(|_| GuestError::Form)?.report {
        Report::TD10(report) => report.report_data,
        Report::TD15(report) => report.base.report_data,
        _ => return Err(GuestError::Form),
    };
    if report_data[..] != asked || quoted != asked {
        return Err(GuestError::OtherData);
    }
    let event_log: Vec<_> = event_log
        .into_iter()
        .map(|event| DstackEventLog {
            imr: event.imr,
            event_type: event.event_type,
            digest: event.digest.into_vec(),
            event: event.event,
            event_payload: event.event_payload.into_vec(),
            version: event.version.unwrap_or(1),
            preimage: event.preimage,
        })
        .collect();
    let event_log = serde_json::to_string(&event_log).map_err(|_| GuestError::Form)?;
    Ok(json!({
        "quote": hex::encode(quote),
        "quote_report_data": hex::encode(report_data),
        "event_log": event_log,
        "vm_config": config,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use aci_client::aci::verifier::verify_dstack_event_log;

    /// The recorded answer of a real machine (dstack 0.6.5, TDX).
    fn recorded() -> Vec<u8> {
        let answer: Value =
            serde_json::from_str(include_str!("../tests/fixtures/tdx-lite-v1-attest.json"))
                .unwrap();
        hex::decode(answer["attestation"].as_str().unwrap()).unwrap()
    }

    #[test]
    fn a_real_attestation_becomes_evidence_that_verifies() {
        let evidence = evidence(&recorded(), [0x42; 64]).unwrap();
        let quote = hex::decode(evidence["quote"].as_str().unwrap()).unwrap();
        let quote = Quote::parse(&quote).unwrap();
        verify_dstack_event_log(&evidence, &quote.report).unwrap();
    }

    #[test]
    fn a_quote_over_other_data_is_refused() {
        assert!(matches!(
            evidence(&recorded(), [0x43; 64]),
            Err(GuestError::OtherData)
        ));
        assert!(matches!(
            evidence(b"\x80", [0x42; 64]),
            Err(GuestError::Form)
        ));
    }
}
