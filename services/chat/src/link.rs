//! The way to a gateway that has proven itself. A credential or a prompt goes
//! only over TLS to a key that a fresh report of an accepted release attests,
//! and a prompt only for a model that this gateway holds to its own signed list
//! of releases. Without such a report and such a list nothing is sent.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex as SyncMutex};
use std::time::Duration;

use aci_client::aci::tls::{SpkiObservations, host_of, is_pin_mismatch, observing_spki_tls};
use aci_client::aci::types::AttestationReport;
use aci_client::aci::verifier::{
    Appraisal, AppraisalInputs, ChannelEvidence, CheckId, CheckResult, CustodyEvidence,
    DEFAULT_PCCS_URL, FailureCause, Outcome, QuoteSource, QuoteStepError, appraise_report,
};
use reqwest::{Client, RequestBuilder, Response, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use tokio::sync::Mutex;
use tokio::time::{Instant, timeout};

use crate::error::ErrorKind;
use crate::gateway::{client_builder, read};
use crate::now;
use crate::releases::Releases;

/// How long one report is relied on, and one refusal.
const RECHECK: Duration = Duration::from_secs(10 * 60);
const REFUSED: Duration = Duration::from_secs(5);
const CHECK_TIME: Duration = Duration::from_secs(45);
const REPORT_LIMIT: usize = 2 * 1024 * 1024;
const MODEL_LIST_LIMIT: usize = 1024 * 1024;
/// How long ago the gateway may have confirmed that its list is the newest: it
/// asks every few minutes, and the list's host may be down for some hours.
const MODEL_LIST_AGE: u64 = 24 * 60 * 60;
const REPORTS_KEPT: usize = 16;
/// How often a report is asked for that another replica may hold.
const REPORT_TRIES: usize = 4;

/// The checks a gateway or a computer must pass. Custody of a gateway's receipt key
/// is not one: the release names the KMS that released all its keys.
const REQUIRED: [CheckId; 5] = [
    CheckId::Quote,
    CheckId::Binding,
    CheckId::Expiry,
    CheckId::Provenance,
    CheckId::Channel,
];

/// How the hardware's signature under a gateway's quote is checked.
#[derive(Clone, Copy, Debug, Default)]
pub enum QuoteCheck {
    /// Up to Intel's root key.
    #[default]
    Vendor,
    /// Not at all, because tests have no hardware that signs. Everything else
    /// is checked as always.
    #[cfg(feature = "stand-ins")]
    Unsigned,
    /// Up to Intel's root key, whose certificates nobody can be asked for.
    #[cfg(feature = "stand-ins")]
    Offline,
}

impl QuoteCheck {
    pub fn source(self) -> QuoteSource<'static> {
        match self {
            Self::Vendor => QuoteSource::Online {
                pccs_url: DEFAULT_PCCS_URL,
            },
            #[cfg(feature = "stand-ins")]
            Self::Offline => QuoteSource::Online {
                pccs_url: "https://127.0.0.1:1",
            },
            #[cfg(feature = "stand-ins")]
            Self::Unsigned => QuoteSource::Offline {
                reason: "a stand-in signs nothing",
            },
        }
    }

    /// The first check that a machine did not pass, and why.
    pub fn failure(self, appraisal: &Appraisal) -> Option<(CheckId, String)> {
        REQUIRED.into_iter().find_map(|check| {
            let result = appraisal.results.iter().find(|result| result.id == check);
            let passed = result.is_some_and(|result| self.passed(result));
            let detail = || result.map_or(String::new(), |result| result.detail.clone());
            (!passed).then(|| (check, detail()))
        })
    }

    /// Whether the vendor's certificates could not be had, so that nobody knows
    /// whether the quote is good.
    pub fn is_open(appraisal: &Appraisal) -> bool {
        appraisal.results.iter().any(|result| {
            matches!(
                &result.outcome,
                Outcome::Failed(FailureCause::Quote(QuoteStepError::Collateral { .. }))
            )
        })
    }

    /// What a machine should mend, though it passed.
    pub fn warnings(appraisal: &Appraisal) -> impl Iterator<Item = &str> {
        let results = appraisal.results.iter();
        let required = results.filter(|result| REQUIRED.contains(&result.id));
        required.filter_map(|result| result.warning.as_deref())
    }

    fn passed(self, result: &CheckResult) -> bool {
        #[cfg(feature = "stand-ins")]
        if let (Self::Unsigned, CheckId::Quote) = (self, result.id) {
            return matches!(result.outcome, Outcome::Unevaluable(_));
        }
        result.passed()
    }
}

/// A report with which a gateway proved itself, for clients to check again.
#[derive(Clone, Serialize)]
pub struct ProvenReport {
    #[serde(skip)]
    digest: String,
    nonce: String,
    report: Arc<RawValue>,
}

#[derive(Debug, thiserror::Error)]
enum Refusal {
    #[error("no report could be read")]
    NoReport,
    #[error("{check:?}: {detail}")]
    Check { check: CheckId, detail: String },
    #[error("no client could be made")]
    Client,
    #[error("no release list holds now")]
    NoList,
    #[error("it holds its models to no list of releases that it confirmed lately")]
    NoModelList,
}

/// A gateway that has proven itself, and a client that reaches only it.
#[derive(Clone)]
struct Proven {
    http: Client,
    seen: Arc<SpkiObservations>,
    since: Instant,
    not_after: u64,
    obeys_header_at: Vec<String>,
    held: Arc<HashSet<String>>,
}

/// What a report says that was found good.
struct Accepted {
    not_after: u64,
    /// The TLS keys it attests for this address.
    pins: Vec<String>,
    /// The paths where the gateway obeys a demand for verified hardware that
    /// stands in a header.
    obeys_header_at: Vec<String>,
}

/// The gateway's signed list of the releases that may serve its models, as far as
/// it matters here.
#[derive(Deserialize)]
struct ModelList {
    /// In Unix seconds.
    verified_at: Option<u64>,
    list: Document,
}

#[derive(Deserialize)]
struct Document {
    schema: String,
    workloads: HashMap<String, Workload>,
}

#[derive(Deserialize)]
struct Workload {
    models: Vec<String>,
    enforce: bool,
}

pub struct Link {
    root: Url,
    host: String,
    releases: Releases,
    quotes: QuoteCheck,
    /// The last check, and what came of it.
    last: Mutex<Option<(Instant, Result<Proven, ErrorKind>)>>,
    reports: SyncMutex<VecDeque<ProvenReport>>,
}

impl Link {
    /// None if the address has no TLS key that a report could attest.
    pub fn new(root: Url, releases: Releases, quotes: QuoteCheck) -> Option<Self> {
        let host = host_of(root.as_str()).ok()?;
        (root.scheme() == "https").then(|| Self {
            root,
            host,
            releases,
            quotes,
            last: Mutex::default(),
            reports: SyncMutex::default(),
        })
    }

    fn url(&self, path: &[&str]) -> Url {
        let mut url = self.root.clone();
        if let Ok(mut segments) = url.path_segments_mut() {
            segments.pop_if_empty().extend(path);
        }
        url
    }

    /// Sends a request once to the proven gateway. If the gateway shows another
    /// key, the handshake fails before anything is sent; then it has to prove
    /// itself again.
    pub async fn send(
        &self,
        path: &[&str],
        request: impl Fn(&Client, Url) -> RequestBuilder,
    ) -> Result<Response, ErrorKind> {
        self.send_if(None, false, path, request).await
    }

    /// The same for a request whose content goes to a model. The gateway lets any
    /// machine serve a model that its list does not name, so such a model gets
    /// nothing.
    pub async fn ask(
        &self,
        model: &str,
        path: &[&str],
        request: impl Fn(&Client, Url) -> RequestBuilder,
    ) -> Result<Response, ErrorKind> {
        self.send_if(Some(model), false, path, request).await
    }

    /// The same for a request that demands verified hardware in a header. A
    /// gateway that does not say that it obeys this header gets nothing.
    pub async fn ask_with_header(
        &self,
        model: &str,
        path: &[&str],
        request: impl Fn(&Client, Url) -> RequestBuilder,
    ) -> Result<Response, ErrorKind> {
        self.send_if(Some(model), true, path, request).await
    }

    /// The models that the gateway holds to its list, in lower case.
    pub async fn held(&self) -> Result<Arc<HashSet<String>>, ErrorKind> {
        Ok(self.proven().await?.held)
    }

    async fn send_if(
        &self,
        model: Option<&str>,
        demands_in_header: bool,
        path: &[&str],
        request: impl Fn(&Client, Url) -> RequestBuilder,
    ) -> Result<Response, ErrorKind> {
        let url = self.url(path);
        let mut proven = self.proven().await?;
        for again in [true, false] {
            if demands_in_header && !proven.obeys_header_at.iter().any(|path| path == url.path()) {
                break;
            }
            if let Some(model) = model
                && !proven.held.contains(&model.to_ascii_lowercase())
            {
                return Err(ErrorKind::ModelUnavailable);
            }
            match request(&proven.http, url.clone()).send().await {
                Ok(response) => return Ok(response),
                Err(error) if is_pin_mismatch(&error) => {
                    self.doubt(proven.since).await;
                    if !again {
                        break;
                    }
                    proven = self.proven().await?;
                }
                Err(_) => return Err(ErrorKind::Service),
            }
        }
        Err(ErrorKind::Verification)
    }

    /// Those who come at once wait for one check.
    async fn proven(&self) -> Result<Proven, ErrorKind> {
        let mut last = self.last.lock().await;
        match &*last {
            Some((at, Ok(proven))) if at.elapsed() < RECHECK && now() < proven.not_after => {
                return Ok(proven.clone());
            }
            Some((at, Err(kind))) if at.elapsed() < REFUSED => return Err(*kind),
            _ => {}
        }
        // If the caller leaves during the check, nothing old is relied on.
        *last = None;
        let checked = timeout(CHECK_TIME, self.prove()).await;
        let result = checked
            .unwrap_or(Err(Refusal::NoReport))
            .map_err(|refusal| self.refuse(&refusal));
        *last = Some((Instant::now(), result.clone()));
        result
    }

    fn refuse(&self, refusal: &Refusal) -> ErrorKind {
        tracing::error!(gateway = self.host, %refusal, "a gateway was not accepted");
        match refusal {
            Refusal::Check { .. } | Refusal::NoList | Refusal::NoModelList => {
                ErrorKind::Verification
            }
            Refusal::NoReport | Refusal::Client => ErrorKind::Service,
        }
    }

    /// Forgets this proof, unless a newer one has taken its place.
    async fn doubt(&self, since: Instant) {
        let mut last = self.last.lock().await;
        if matches!(&*last, Some((_, Ok(proven))) if proven.since == since) {
            *last = None;
        }
    }

    async fn prove(&self) -> Result<Proven, Refusal> {
        let seen = Arc::new(SpkiObservations::default());
        let tls = observing_spki_tls(seen.clone()).map_err(|_| Refusal::Client)?;
        let http = client_builder()
            .use_preconfigured_tls(tls)
            .build()
            .map_err(|_| Refusal::Client)?;
        let accepted = self.check(&http, &seen).await?;
        // The one connection so far showed a key among these.
        seen.pin(&self.host, &accepted.pins);
        let (held, list_until) = self.model_list(&http).await?;
        Ok(Proven {
            http,
            seen,
            since: Instant::now(),
            not_after: accepted.not_after.min(list_until),
            obeys_header_at: accepted.obeys_header_at,
            held: Arc::new(held),
        })
    }

    /// The models that the gateway holds to its list, and until when that is
    /// relied on. A model may stand in several workloads, which agree.
    async fn model_list(&self, http: &Client) -> Result<(HashSet<String>, u64), Refusal> {
        let request = http.get(self.url(&["accepted-releases"])).send();
        let response = request.await.map_err(|_| Refusal::NoReport)?;
        if !response.status().is_success() {
            return Err(Refusal::NoModelList);
        }
        let body = read(response, MODEL_LIST_LIMIT).await;
        let body = body.map_err(|_| Refusal::NoReport)?;
        let ModelList { verified_at, list } =
            serde_json::from_slice(&body).map_err(|_| Refusal::NoModelList)?;
        let until = verified_at.map_or(0, |at| at.saturating_add(MODEL_LIST_AGE));
        if list.schema != "accepted-releases/v1" || until <= now() {
            return Err(Refusal::NoModelList);
        }
        let enforced = list.workloads.into_values().filter(|load| load.enforce);
        let names = enforced.flat_map(|load| load.models);
        Ok((names.map(|name| name.to_ascii_lowercase()).collect(), until))
    }

    /// Asks for a fresh report and checks it.
    async fn check(&self, http: &Client, seen: &SpkiObservations) -> Result<Accepted, Refusal> {
        // A machine of a release that does not list this host does not belong here.
        let (releases, expires) = self.releases.of(&self.host).ok_or(Refusal::NoList)?;
        let mut nonce = [0; 32];
        getrandom::fill(&mut nonce).map_err(|_| Refusal::Client)?;
        let nonce = hex::encode(nonce);
        let response = http
            .get(self.url(&["aci", "attestation"]))
            .query(&[("nonce", &nonce)])
            .send()
            .await
            .map_err(|_| Refusal::NoReport)?;
        if response.status() != StatusCode::OK {
            return Err(Refusal::NoReport);
        }
        let body = read(response, REPORT_LIMIT).await;
        let body = body.map_err(|_| Refusal::NoReport)?;
        let raw: Box<RawValue> = serde_json::from_slice(&body).map_err(|_| Refusal::NoReport)?;
        let report: AttestationReport =
            serde_json::from_str(raw.get()).map_err(|_| Refusal::NoReport)?;
        let seen = seen.observed_spki(&self.host).unwrap_or_default();
        let appraisal = appraise_report(AppraisalInputs {
            report: &report,
            nonce: Some(&nonce),
            now_secs: now(),
            expiry_waived: false,
            quote: self.quotes.source(),
            accepted_composes: &[],
            accepted_releases: Some(&releases),
            custody: CustodyEvidence::NotConfigured {
                reason: "the release names the KMS",
            },
            channel: ChannelEvidence::Observed {
                origin: self.root.as_str(),
                spki_sha256: &seen,
            },
            explain: false,
        })
        .await
        .map_err(|_| Refusal::NoReport)?;
        if let Some((check, detail)) = self.quotes.failure(&appraisal) {
            return Err(Refusal::Check { check, detail });
        }
        for warning in QuoteCheck::warnings(&appraisal) {
            tracing::warn!(gateway = self.host, warning, "a gateway's hardware");
        }
        let identity = appraisal.identity.ok_or(Refusal::NoReport)?;
        self.keep(ProvenReport {
            digest: identity.keyset_digest,
            nonce,
            report: raw.into(),
        });
        Ok(Accepted {
            not_after: identity.keyset.not_after.min(expires),
            pins: appraisal.tls_pins,
            obeys_header_at: report
                .service_capabilities
                .supported_multipart_constraint_endpoints,
        })
    }

    fn keep(&self, report: ProvenReport) {
        let mut reports = self
            .reports
            .lock()
            .expect("the reports lock is never poisoned");
        reports.retain(|kept| kept.digest != report.digest);
        reports.push_front(report);
        reports.truncate(REPORTS_KEPT);
    }

    /// The report that attests the keyset of this digest.
    pub fn report(&self, digest: &str) -> Option<ProvenReport> {
        let reports = self
            .reports
            .lock()
            .expect("the reports lock is never poisoned");
        reports.iter().find(|kept| kept.digest == digest).cloned()
    }

    /// Makes sure that the report behind a receipt is here. Another replica may
    /// have signed it, with a keyset of its own.
    pub async fn learn(&self, digest: &str) {
        for _ in 0..REPORT_TRIES {
            if self.report(digest).is_some() {
                return;
            }
            let Ok(Proven { http, seen, .. }) = self.proven().await else {
                return;
            };
            if let Ok(Err(refusal)) = timeout(CHECK_TIME, self.check(&http, &seen)).await {
                self.refuse(&refusal);
                return;
            }
        }
    }
}
