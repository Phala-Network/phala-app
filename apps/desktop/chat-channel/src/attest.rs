//! Whether a sealing key belongs to a reviewed release of the service, on
//! genuine hardware.

use std::time::{SystemTime, UNIX_EPOCH};

use aci_client::aci::{
    types::AttestationReport,
    verifier::{
        appraise_report, Appraisal, AppraisalInputs, ChannelEvidence, CheckId, CustodyEvidence,
        FailureCause, GatewayRelease, Outcome, QuoteSource, QuoteStepError, DEFAULT_PCCS_URL,
    },
};
use serde::Serialize;

use crate::ChannelError;

/// The keyset's name for keys of the one suite the channel speaks.
const SEALING_KEY: &str = "ohttp-mlkem768-x25519-hkdf-sha256-aes-256-gcm";

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Check {
    /// `hardware`, `release` or `key`.
    pub id: &'static str,
    pub passed: bool,
    pub detail: String,
}

/// What this device found out about the service, and what it is based on.
#[derive(Clone, Debug)]
pub struct Proof {
    /// Unix seconds.
    pub at: u64,
    pub checks: Vec<Check>,
    pub nonce: String,
    /// The report as it was received.
    pub report: Vec<u8>,
}

/// Accepts the listed releases alone.
pub struct Verifier {
    releases: Vec<GatewayRelease>,
    #[cfg(feature = "test-root")]
    test: Option<(String, Vec<u8>)>,
}

impl Verifier {
    pub fn new(releases: Vec<GatewayRelease>) -> Self {
        Self {
            releases,
            #[cfg(feature = "test-root")]
            test: None,
        }
    }

    /// Trusts hardware whose certificates lead to `root` (DER) in place of the
    /// vendor's, with collateral from `pccs_url`.
    #[cfg(feature = "test-root")]
    pub fn with_test_root(mut self, pccs_url: String, root: Vec<u8>) -> Self {
        self.test = Some((pccs_url, root));
        self
    }

    fn quote(&self) -> QuoteSource<'_> {
        #[cfg(feature = "test-root")]
        if let Some((pccs_url, root)) = &self.test {
            return QuoteSource::TestRoot { pccs_url, root };
        }
        QuoteSource::Online {
            pccs_url: DEFAULT_PCCS_URL,
        }
    }

    /// Checks the report that was asked for with `nonce`. Gives until when (Unix
    /// seconds) `key`, the hex key configuration, may be used, or why it may not.
    pub(crate) async fn verify(
        &self,
        report: Vec<u8>,
        nonce: String,
        key: &str,
    ) -> (Proof, Result<u64, ChannelError>) {
        let at = now();
        let (checks, not_after) = match self.appraise(&report, &nonce, at, false).await {
            // Not a word about the machine: nobody looked.
            Ok(appraisal) => match unchecked(&appraisal) {
                Some(error) => (Vec::new(), Err(error)),
                None => {
                    let (checks, not_after) = judge(&appraisal, key);
                    (checks, not_after.map_err(ChannelError::Attestation))
                }
            },
            Err(reason) => (Vec::new(), Err(ChannelError::Attestation(reason))),
        };
        let proof = Proof {
            at,
            checks,
            nonce,
            report,
        };
        (proof, not_after)
    }

    pub(crate) async fn appraise(
        &self,
        report: &[u8],
        nonce: &str,
        now: u64,
        expiry_waived: bool,
    ) -> Result<Appraisal, String> {
        let report: AttestationReport =
            serde_json::from_slice(report).map_err(|error| format!("not a report: {error}"))?;
        appraise_report(AppraisalInputs {
            report: &report,
            nonce: Some(nonce),
            now_secs: now,
            expiry_waived,
            quote: self.quote(),
            accepted_composes: &[],
            accepted_releases: Some(&self.releases),
            custody: CustodyEvidence::NotConfigured {
                reason: "the service has no lasting key",
            },
            channel: ChannelEvidence::Unobservable {
                reason: "requests are sealed to the instance itself",
            },
            explain: false,
        })
        .await
    }
}

/// Unix seconds.
pub(crate) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// Why the hardware is neither proven nor refuted: the vendor's certificates
/// could not be fetched, or do not hold at this device's time. It passes no
/// check, but another try may.
pub(crate) fn unchecked(appraisal: &Appraisal) -> Option<ChannelError> {
    appraisal
        .results
        .iter()
        .find_map(|part| match &part.outcome {
            Outcome::Failed(FailureCause::Quote(QuoteStepError::Collateral { .. })) => {
                Some(ChannelError::Attestation(part.detail.clone()))
            }
            Outcome::Failed(FailureCause::Dated(_)) => {
                Some(ChannelError::Clock(part.detail.clone()))
            }
            _ => None,
        })
}

/// Whether all of these checks were made and passed, and what the first that failed says.
pub(crate) fn outcome(appraisal: &Appraisal, parts: &[CheckId]) -> (bool, String) {
    let results = appraisal.results.iter();
    let results: Vec<_> = results.filter(|part| parts.contains(&part.id)).collect();
    let failed = results.iter().find(|part| !part.passed());
    let told = failed.or(results.first());
    (
        results.len() == parts.len() && failed.is_none(),
        told.map_or_else(String::new, |part| part.detail.clone()),
    )
}

/// All three have to pass: hardware that answered this nonce, a listed release,
/// and the very key that requests are sealed to.
fn judge(appraisal: &Appraisal, key: &str) -> (Vec<Check>, Result<u64, String>) {
    let of = |id, parts: &[CheckId]| {
        let (passed, detail) = outcome(appraisal, parts);
        Check { id, passed, detail }
    };
    let keyset = appraisal.identity.as_ref().map(|identity| &identity.keyset);
    let listed = keyset.filter(|keyset| {
        let mut keys = keyset.e2ee_public_keys.iter();
        keys.any(|listed| listed.algo == SEALING_KEY && listed.public_key_hex == key)
    });
    let checks = vec![
        of(
            "hardware",
            &[CheckId::Quote, CheckId::Binding, CheckId::Expiry],
        ),
        of("release", &[CheckId::Provenance]),
        Check {
            id: "key",
            passed: listed.is_some(),
            detail: match listed {
                Some(_) => "the report lists the sealing key",
                None => "the report does not list the sealing key",
            }
            .to_owned(),
        },
    ];
    let verdict = match checks.iter().find(|check| !check.passed) {
        Some(failed) => Err(failed.detail.clone()),
        None => listed
            .map(|keyset| keyset.not_after)
            .ok_or_else(|| "the report has no keyset".to_owned()),
    };
    (checks, verdict)
}
