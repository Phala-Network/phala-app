//! A computer that has proven itself (`services/computer`). Only then, and only over
//! TLS to the key that its proof names, does it get the owner's secret and anything
//! else. The proof says that it is a machine of the one accepted release, and that it
//! never had another owner.

use std::sync::Arc;
use std::time::Duration;

use aci_client::aci::identity::{
    attestation_statement, report_data, report_data_slot, workload_keyset_digest,
};
use aci_client::aci::tls::{SpkiObservations, host_of, observing_spki_tls};
use aci_client::aci::types::AttestationReport;
use aci_client::aci::verifier::{
    AppraisalInputs, ChannelEvidence, CheckId, CustodyEvidence, DstackEventLog, GatewayRelease,
    appraise_report,
};
use bytes::{Bytes, BytesMut};
use reqwest::{Body, Client, Method, RequestBuilder, Response, StatusCode, Url};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::time::{sleep, timeout};
use tokio_util::sync::{CancellationToken, DropGuard};
use zeroize::Zeroizing;

use crate::crypto::ChatKey;
use crate::gateway::{client_builder, read};
use crate::link::QuoteCheck;
use crate::reply::Killed;
use crate::{StartError, guest, now};

/// A file on its way in or out.
pub const FILE_LIMIT: usize = 10 * 1024 * 1024;
/// The name of the entry in the machine's log that names its owner.
const OWNER: &str = "sandbox-owner";
const PROOF_LIMIT: usize = 2 * 1024 * 1024;
const CLAIM_TIME: Duration = Duration::from_secs(45);
/// To check a proof, which may need Intel's newest certificates.
const PROOF_TIME: Duration = Duration::from_secs(45);
/// A command that says nothing still sends an empty line every 10 s.
const SILENCE: Duration = Duration::from_secs(30);
/// More than one line of output takes.
const LINE_LIMIT: usize = 512 * 1024;
const COMPLAINT_LIMIT: usize = 16 * 1024;
const FILE_TIME: Duration = Duration::from_secs(45);
/// Longer than the computer itself takes at most.
const WORKSPACE_TIME: Duration = Duration::from_secs(130);
const END_TIME: Duration = Duration::from_secs(5);
/// It ends by itself after 3 minutes without a request. A model may think longer.
const WAKE_EVERY: Duration = Duration::from_secs(60);

/// How a run comes to a computer.
pub struct Computers {
    releases: [GatewayRelease; 1],
    quotes: QuoteCheck,
}

/// A computer that is ours, for as long as this is held and it is not told to end.
pub struct Computer {
    http: Client,
    root: Url,
    secret: Zeroizing<String>,
    _awake: DropGuard,
}

#[derive(Debug, thiserror::Error)]
pub enum Refusal {
    #[error("its address is none")]
    Address,
    #[error("it does not answer")]
    Unreachable,
    #[error("it has another owner")]
    Claimed,
    #[error("its proof is none")]
    Form,
    #[error("{check:?}: {detail}")]
    Check { check: CheckId, detail: String },
    /// Ours or Intel's fault, not the computer's.
    #[error("its proof could not be checked")]
    Unchecked,
    #[error("its log does not name exactly one owner, this one")]
    Owner,
}

#[derive(Debug)]
pub enum Failure {
    /// The connection broke, or it failed. What was asked may have happened.
    Lost,
    /// It could not be done, in the words of the program that tried.
    Refused(String),
    TooLarge,
    /// There are files already.
    NotEmpty,
}

impl From<reqwest::Error> for Failure {
    fn from(_: reqwest::Error) -> Self {
        Self::Lost
    }
}

/// How a command ended.
#[derive(Clone, Copy, Debug)]
pub enum Ended {
    Exit(i32),
    Killed(Killed),
}

/// What a command says while it runs.
pub enum Said {
    Output(String),
    Ended(Ended),
}

/// The answer to a command. Dropping it closes the connection, which kills the command.
pub struct Running {
    response: Response,
    waiting: BytesMut,
}

impl Computers {
    pub fn new(release: GatewayRelease, quotes: QuoteCheck) -> Result<Self, StartError> {
        if !release.is_computer() {
            return Err(StartError::Computer);
        }
        Ok(Self {
            releases: [release],
            quotes,
        })
    }

    /// Makes the computer at this address the key's own, or finds that it is.
    pub async fn claim(&self, address: &str, key: &ChatKey) -> Result<Computer, Refusal> {
        #[derive(Deserialize)]
        struct Answer {
            keyset: Value,
            #[serde(with = "hex::serde")]
            attestation: Vec<u8>,
            app_compose: String,
        }
        let root = Url::parse(&format!("https://{address}/")).map_err(|_| Refusal::Address)?;
        let host = host_of(root.as_str()).map_err(|_| Refusal::Address)?;
        let seen = Arc::new(SpkiObservations::default());
        let tls = observing_spki_tls(seen.clone()).map_err(|_| Refusal::Unreachable)?;
        let http = client_builder().use_preconfigured_tls(tls).build();
        let http = http.map_err(|_| Refusal::Unreachable)?;
        // The owner depends on the machine's key, which only a connection shows. This
        // asks for nothing, and what follows goes to this key alone.
        let hello = http.get(root.clone()).timeout(CLAIM_TIME).send().await;
        hello.map_err(|_| Refusal::Unreachable)?;
        let tls_key = seen.observed_spki(&host).ok_or(Refusal::Unreachable)?;
        seen.pin(&host, std::slice::from_ref(&tls_key));
        let secret = key.computer_secret(&tls_key);
        let owner: [u8; 32] = Sha256::digest(secret.as_bytes()).into();
        let mut nonce = [0; 32];
        getrandom::fill(&mut nonce).expect("the system has randomness");
        let nonce = hex::encode(nonce);

        let url = root.join("v1/claim").map_err(|_| Refusal::Address)?;
        let claim = json!({ "owner": hex::encode(owner), "nonce": nonce });
        let claim = http.post(url).json(&claim).timeout(CLAIM_TIME);
        let response = claim.send().await;
        let response = response.map_err(|_| Refusal::Unreachable)?;
        match response.status() {
            StatusCode::OK => {}
            StatusCode::CONFLICT => return Err(Refusal::Claimed),
            _ => return Err(Refusal::Unreachable),
        }
        let answer = read(response, PROOF_LIMIT).await;
        let answer = answer.map_err(|_| Refusal::Unreachable)?;
        let answer: Answer = serde_json::from_slice(&answer).map_err(|_| Refusal::Form)?;

        let digest = workload_keyset_digest(&answer.keyset).map_err(|_| Refusal::Form)?;
        let statement = attestation_statement(&digest, Some(&nonce)).map_err(|_| Refusal::Form)?;
        let data = report_data(&statement);
        let evidence = guest::evidence(&answer.attestation, report_data_slot(data));
        let mut evidence = evidence.map_err(|_| Refusal::Form)?;
        evidence["app_compose"] = answer.app_compose.into();
        let report: AttestationReport = serde_json::from_value(json!({
            "api_version": "aci/1",
            "workload_keyset_digest": digest,
            "attestation": {
                "tee_type": "tdx",
                "workload_keyset": answer.keyset,
                "report_data": hex::encode(data),
                // It states none. The accepted release says all that it runs.
                "source_provenance": { "image_digest": self.releases[0].name() },
                "evidence": evidence,
            },
        }))
        .map_err(|_| Refusal::Form)?;
        let appraisal = appraise_report(AppraisalInputs {
            report: &report,
            nonce: Some(&nonce),
            now_secs: now(),
            expiry_waived: false,
            quote: self.quotes.source(),
            accepted_composes: &[],
            accepted_releases: Some(&self.releases),
            custody: CustodyEvidence::NotConfigured {
                reason: "it has no receipt key",
            },
            channel: ChannelEvidence::Observed {
                origin: root.as_str(),
                spki_sha256: &tls_key,
            },
            explain: false,
        });
        let appraisal = timeout(PROOF_TIME, appraisal).await;
        let appraisal = appraisal.map_err(|_| Refusal::Unchecked)?;
        let appraisal = appraisal.map_err(|_| Refusal::Form)?;
        if QuoteCheck::is_open(&appraisal) {
            return Err(Refusal::Unchecked);
        }
        if let Some((check, detail)) = self.quotes.failure(&appraisal) {
            return Err(Refusal::Check { check, detail });
        }
        // The checks have replayed this log to the quote.
        if !has_one_owner(&report.attestation.evidence, &owner) {
            return Err(Refusal::Owner);
        }
        for warning in QuoteCheck::warnings(&appraisal) {
            tracing::warn!(warning, "a computer's hardware");
        }
        Ok(Computer::new(http, root, secret))
    }
}

/// Whether the log of a machine names this owner after its start, and nothing else.
fn has_one_owner(evidence: &Value, owner: &[u8]) -> bool {
    let log = evidence["event_log"].as_str().unwrap_or_default();
    let events: Vec<DstackEventLog> = serde_json::from_str(log).unwrap_or_default();
    let mut events = events.iter().filter(|event| event.imr == 3);
    let started = events.any(|event| event.is_runtime_event() && event.event == "system-ready");
    let after: Vec<_> = events.collect();
    started
        && matches!(after[..], [event] if event.is_runtime_event()
            && event.event == OWNER && event.event_payload == owner)
}

impl Computer {
    fn new(http: Client, root: Url, secret: Zeroizing<String>) -> Self {
        let released = CancellationToken::new();
        let computer = Self {
            http,
            root,
            secret,
            _awake: released.clone().drop_guard(),
        };
        let wake = computer.request(Method::GET, "v1/claim");
        tokio::spawn(released.run_until_cancelled_owned(async move {
            loop {
                sleep(WAKE_EVERY).await;
                if let Some(wake) = wake.try_clone() {
                    // If it is gone, the next step finds out.
                    let _ = wake.timeout(SILENCE).send().await;
                }
            }
        }));
        computer
    }

    fn request(&self, method: Method, path: &str) -> RequestBuilder {
        let mut url = self.root.clone();
        url.set_path(path);
        let request = self.http.request(method, url);
        request.bearer_auth(self.secret.as_str())
    }

    /// Sends a command, once.
    pub async fn start(&self, command: &str, seconds: u64) -> Result<Running, Failure> {
        let command = json!({ "command": command, "timeout_seconds": seconds });
        let request = self.request(Method::POST, "v1/commands").json(&command);
        // The answer begins before the command does.
        let response = timeout(SILENCE, request.send()).await;
        let response = response.map_err(|_| Failure::Lost)??;
        Ok(Running {
            response: accepted(response).await?,
            waiting: BytesMut::new(),
        })
    }

    pub async fn write(&self, path: &str, content: Bytes) -> Result<(), Failure> {
        let request = self.request(Method::PUT, "v1/files").body(content);
        let request = request.query(&[("path", path)]).timeout(FILE_TIME);
        accepted(request.send().await?).await?;
        Ok(())
    }

    /// Puts a file beside what is there, under a free name if another has this one.
    /// Returns its path.
    pub async fn add(&self, path: &str, content: Bytes) -> Result<String, Failure> {
        #[derive(Deserialize)]
        struct Added {
            path: String,
        }
        let request = self.request(Method::POST, "v1/files").body(content);
        let request = request.query(&[("path", path)]).timeout(FILE_TIME);
        let answer = read(accepted(request.send().await?).await?, COMPLAINT_LIMIT).await;
        let answer = answer.map_err(|_| Failure::Lost)?;
        let Added { path } = serde_json::from_slice(&answer).map_err(|_| Failure::Lost)?;
        Ok(path)
    }

    pub async fn read(&self, path: &str) -> Result<Bytes, Failure> {
        let request = self.request(Method::GET, "v1/files");
        let request = request.query(&[("path", path)]).timeout(FILE_TIME);
        let content = read(accepted(request.send().await?).await?, FILE_LIMIT).await;
        content.map_err(|_| Failure::Lost)
    }

    /// Unpacks saved files.
    pub async fn load(&self, archive: Body) -> Result<(), Failure> {
        let request = self.request(Method::PUT, "v1/workspace").body(archive);
        accepted(request.timeout(WORKSPACE_TIME).send().await?).await?;
        Ok(())
    }

    /// All files. If the answer breaks off, it is not complete.
    pub async fn save(&self) -> Result<Response, Failure> {
        let request = self.request(Method::GET, "v1/workspace");
        accepted(request.timeout(WORKSPACE_TIME).send().await?).await
    }

    /// Tells the machine to end. It ends by itself too, if this does not arrive.
    pub async fn end(self) {
        let request = self.request(Method::DELETE, "v1/claim");
        let _ = request.timeout(END_TIME).send().await;
    }
}

async fn accepted(response: Response) -> Result<Response, Failure> {
    match response.status() {
        status if status.is_success() => Ok(response),
        StatusCode::PAYLOAD_TOO_LARGE => Err(Failure::TooLarge),
        StatusCode::CONFLICT => Err(Failure::NotEmpty),
        StatusCode::BAD_REQUEST => Err(Failure::Refused("This is not valid.".into())),
        StatusCode::UNPROCESSABLE_ENTITY => {
            let body = read(response, COMPLAINT_LIMIT).await;
            let body: Value = serde_json::from_slice(&body.map_err(|_| Failure::Lost)?)
                .map_err(|_| Failure::Lost)?;
            let message = body["error"]["message"].as_str().unwrap_or_default();
            Err(Failure::Refused(message.to_owned()))
        }
        _ => Err(Failure::Lost),
    }
}

impl Running {
    /// What the command says next. An answer that ends without saying how the command
    /// ended is lost. It may be dropped while it waits, and loses nothing.
    pub async fn next(&mut self) -> Result<Said, Failure> {
        #[derive(Deserialize)]
        struct Line {
            output: Option<String>,
            exit: Option<i32>,
            killed: Option<Killed>,
        }
        loop {
            while let Some(end) = self.waiting.iter().position(|byte| *byte == b'\n') {
                let line = self.waiting.split_to(end + 1);
                if end == 0 {
                    continue;
                }
                let line: Line = serde_json::from_slice(&line).map_err(|_| Failure::Lost)?;
                return match line {
                    Line {
                        output: Some(output),
                        ..
                    } => Ok(Said::Output(output)),
                    Line {
                        killed: Some(by), ..
                    } => Ok(Said::Ended(Ended::Killed(by))),
                    Line {
                        exit: Some(code), ..
                    } => Ok(Said::Ended(Ended::Exit(code))),
                    _ => Err(Failure::Lost),
                };
            }
            let more = timeout(SILENCE, self.response.chunk()).await;
            let more = more.map_err(|_| Failure::Lost)??.ok_or(Failure::Lost)?;
            if self.waiting.len() + more.len() > LINE_LIMIT {
                return Err(Failure::Lost);
            }
            self.waiting.extend_from_slice(&more);
        }
    }
}
