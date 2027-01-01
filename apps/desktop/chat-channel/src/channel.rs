//! The sealed channel to the chat service: OHTTP E2EE v3
//! (`spec/ohttp-e2ee.md` of private-ai-gateway), with the behaviour of its
//! TypeScript client (`clients/verifier-ts/src/ohttp`).
//!
//! A key is used only after a [`Verifier`] accepted a fresh report for it, so
//! nothing private leaves the device before. There is no plaintext fallback, and
//! a request that may have run is never sent again.

use std::{
    error::Error as StdError,
    io,
    pin::Pin,
    sync::{
        atomic::{AtomicI64, Ordering},
        Arc, Mutex as StdMutex, OnceLock, PoisonError,
    },
    task::{Context, Poll},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use bhttp::{
    stream::{AsyncMessage, AsyncReadMessage},
    Message, Mode,
};
use futures_util::{
    future::BoxFuture,
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    stream::BoxStream,
    StreamExt, TryFutureExt, TryStreamExt,
};
use ohttp::{
    hpke::{Aead, Kdf, Kem},
    ClientRequest, KeyConfig, SymmetricSuite,
};
use reqwest::{header, Response};
use serde::{Deserialize, Serialize};
use tokio::sync::{oneshot, Mutex};
use url::Url;
use zeroize::Zeroizing;

use crate::attest::{Proof, Verifier};

const GATEWAY_PATH: &str = "/.well-known/ohttp-gateway";
const KEY_PROBLEM: &str = "https://iana.org/assignments/http-problem-types#ohttp-key";
const DATE_PROBLEM: &str = "https://iana.org/assignments/http-problem-types#date";
const SUITE: SymmetricSuite = SymmetricSuite::new(Kdf::HkdfSha256, Aead::Aes256Gcm);
/// The 300-second window of the service plus one second for rounding.
const CLOCK_BEHIND: i64 = 301_000;
const CONFIRM_TIMEOUT: Duration = Duration::from_secs(30);
/// The service writes every 100 ms, an older one breaks every silence after 15 seconds: a longer one is a dead connection.
const READ_TIMEOUT: Duration = Duration::from_secs(40);
const MAX_KEYS: usize = 64 * 1024;
const MAX_REPORT: usize = 8 * 1024 * 1024;
const MAX_PROBLEM: usize = 64 * 1024;
/// Only this module writes these.
const OWN_HEADERS: [&str; 5] = ["authorization", "x-issuer", "date", "host", "cookie"];

#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum ChannelError {
    #[error("The secure hardware could not be verified: {0}")]
    Attestation(String),
    /// Nothing else speaks against the machine. Nothing was sent to it.
    #[error("The secure hardware could not be verified at this device's time: {0}")]
    Clock(String),
    #[error("The service refused the key of this request. It was not sent again.")]
    OhttpKey,
    #[error("The service refused the time of this request. It was not sent again.")]
    Date,
    /// Answered outside the seal.
    #[error("The service refused the encrypted request (HTTP {0}).")]
    Refused(u16),
    #[error("The connection ended before the answer was complete.")]
    Incomplete,
    #[error("The answer is not what the service sealed.")]
    InvalidResponse,
    #[error("This request cannot be sent: {0}")]
    UnsupportedRequest(&'static str),
    #[error("Could not reach the service.")]
    Network,
}

/// What signs the requests in, sent only inside the seal.
#[derive(Clone, Serialize, Deserialize)]
pub struct Credential {
    pub issuer: String,
    pub token: Zeroizing<String>,
}

pub struct Request {
    pub method: String,
    /// Path and query.
    pub path: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

struct ConfirmedKey {
    config: Vec<u8>,
    not_after: u64,
}

pub struct Channel {
    gateway: Url,
    authority: String,
    http: reqwest::Client,
    verifier: Verifier,
    /// The last report, whether it was accepted or not.
    proof: StdMutex<Option<Arc<Proof>>>,
    /// Held while a key is being confirmed, so that all requests wait for one check.
    confirmed: Mutex<Option<Arc<ConfirmedKey>>>,
    /// The service's clock minus the device's, in milliseconds. Learned only
    /// from answers sealed under a confirmed key.
    clock: AtomicI64,
}

impl Channel {
    pub fn new(gateway: &str, verifier: Verifier) -> Result<Self, ChannelError> {
        let origin = Url::parse(gateway)
            .map_err(|_| ChannelError::UnsupportedRequest("the service's address is no URL"))?;
        let local = cfg!(feature = "test-root") && origin.host_str() == Some("127.0.0.1");
        if origin.scheme() != "https" && !local {
            return Err(ChannelError::UnsupportedRequest(
                "the service's address is not HTTPS",
            ));
        }
        Ok(Self {
            gateway: origin
                .join(GATEWAY_PATH)
                .map_err(|_| ChannelError::UnsupportedRequest("the service's address is no URL"))?,
            authority: origin.authority().to_owned(),
            http: http_client()?,
            verifier,
            proof: StdMutex::default(),
            confirmed: Mutex::new(None),
            clock: AtomicI64::new(0),
        })
    }

    /// Verifies the service now rather than with the first request.
    pub async fn confirm(&self) -> Result<(), ChannelError> {
        self.confirmed_key().await.map(drop)
    }

    /// What was found out about the service last, also when it was refused.
    pub fn proof(&self) -> Option<Arc<Proof>> {
        let proof = self.proof.lock();
        proof.unwrap_or_else(PoisonError::into_inner).clone()
    }

    pub async fn send(
        &self,
        request: &Request,
        credential: Option<&Credential>,
    ) -> Result<Reply, ChannelError> {
        if request
            .headers
            .iter()
            .any(|(name, _)| OWN_HEADERS.contains(&name.to_ascii_lowercase().as_str()))
        {
            return Err(ChannelError::UnsupportedRequest("a reserved header is set"));
        }
        let key = self.confirmed_key().await?;
        match self.exchange(&key.config, request, credential).await {
            Ok((reply, clock)) => {
                self.clock.store(clock, Ordering::Relaxed);
                Ok(reply)
            }
            Err(ChannelError::OhttpKey) => {
                // This refusal is not sealed, so anyone on the way can fake it
                // to make a held back request run twice. Only later requests
                // get a new key.
                let mut confirmed = self.confirmed.lock().await;
                if confirmed.as_ref().is_some_and(|now| Arc::ptr_eq(now, &key)) {
                    *confirmed = None;
                }
                Err(ChannelError::OhttpKey)
            }
            Err(error) => Err(error),
        }
    }

    async fn confirmed_key(&self) -> Result<Arc<ConfirmedKey>, ChannelError> {
        let mut confirmed = self.confirmed.lock().await;
        if let Some(key) = &*confirmed {
            if i64::try_from(key.not_after).unwrap_or(i64::MAX) > now() / 1000 {
                return Ok(key.clone());
            }
        }
        *confirmed = None;
        let key = tokio::time::timeout(CONFIRM_TIMEOUT, self.confirm_key())
            .await
            .map_err(|_| ChannelError::Network)??;
        Ok(confirmed.insert(Arc::new(key)).clone())
    }

    /// Asks for a report through the key itself, and without a credential.
    async fn confirm_key(&self) -> Result<ConfirmedKey, ChannelError> {
        let keys = self.http.get(self.gateway.clone());
        let keys = answer(keys, 0).await?;
        if !keys.status().is_success() {
            return Err(ChannelError::Refused(keys.status().as_u16()));
        }
        let config = usable_key(&read_plain(keys, MAX_KEYS).await?)?;
        let mut nonce = [0; 32];
        getrandom::fill(&mut nonce)
            .map_err(|_| ChannelError::UnsupportedRequest("there is no randomness"))?;
        let nonce = hex::encode(nonce);
        let request = Request {
            method: "GET".to_owned(),
            path: format!("/v1/aci/attestation?nonce={nonce}"),
            headers: Vec::new(),
            body: Vec::new(),
        };
        let (mut reply, _) = self.exchange(&config, &request, None).await?;
        if reply.status != 200 {
            return Err(ChannelError::Attestation(format!(
                "the service gave no report (HTTP {})",
                reply.status
            )));
        }
        let report = reply.read_all(MAX_REPORT).await?;
        let key = hex::encode(&config);
        let (proof, not_after) = self.verifier.verify(report, nonce, &key).await;
        let proof = Some(Arc::new(proof));
        *self.proof.lock().unwrap_or_else(PoisonError::into_inner) = proof;
        Ok(ConfirmedKey {
            config,
            not_after: not_after?,
        })
    }

    /// Sends under the date rule: seals again once, and only when the service's
    /// clock shows that the first request can never run. Returns the clock too.
    async fn exchange(
        &self,
        key: &[u8],
        request: &Request,
        credential: Option<&Credential>,
    ) -> Result<(Reply, i64), ChannelError> {
        let mut clock = self.clock.load(Ordering::Relaxed);
        for retried in [false, true] {
            let sent = (now() + clock) / 1000 * 1000;
            let started = Instant::now();
            let mut reply = self.post(key, request, credential, sent).await?;
            if reply.status != 400 || !reply.is_problem() {
                return Ok((reply, clock));
            }
            // Read in full, so that all of it is authentic, its `Date` too.
            let problem = reply.read_all(MAX_PROBLEM).await?;
            if problem_type(&problem).as_deref() != Some(DATE_PROBLEM) {
                reply.buffered = Some(problem);
                return Ok((reply, clock));
            }
            let theirs = reply.header("date").and_then(parse_date);
            let ours = sent + i64::try_from(started.elapsed().as_millis()).unwrap_or(i64::MAX);
            match theirs {
                Some(theirs) if !retried && theirs - ours > CLOCK_BEHIND => clock = theirs - now(),
                _ => break,
            }
        }
        Err(ChannelError::Date)
    }

    async fn post(
        &self,
        key: &[u8],
        request: &Request,
        credential: Option<&Credential>,
        date: i64,
    ) -> Result<Reply, ChannelError> {
        let plain = encode(request, &self.authority, credential, date)?;
        let (sealed, arrived, opened) = seal(key, &plain).await?;
        let length = sealed.len();
        let request = self
            .http
            .post(self.gateway.clone())
            .header(header::CONTENT_TYPE, "message/ohttp-chunked-req")
            .header("incremental", "?1")
            .body(sealed);
        let response = answer(request, length).await?;
        let status = response.status().as_u16();
        let media = media_type(
            response
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok()),
        );
        if status != 200 || media != "message/ohttp-chunked-res" {
            let refusal = read_plain(response, MAX_PROBLEM).await.unwrap_or_default();
            let refused_key = status == 400
                && media == "application/problem+json"
                && problem_type(&refusal).as_deref() == Some(KEY_PROBLEM);
            return Err(if refused_key {
                ChannelError::OhttpKey
            } else {
                ChannelError::Refused(status)
            });
        }
        // The receiver is `opened`, which is alive.
        let _ = arrived.send(response.bytes_stream().map_err(io::Error::other).boxed());
        Reply::open(opened).await
    }
}

/// The answer, opened as it arrives. Dropping it closes the connection.
pub struct Reply {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    /// How much content is still to come, if the answer says so. Zeros follow it.
    content: Option<usize>,
    /// Already read, and not handed out yet.
    buffered: Option<Vec<u8>>,
    message: AsyncMessage<Opened>,
    opened: Opened,
    ended: bool,
}

impl Reply {
    async fn open(opened: Opened) -> Result<Self, ChannelError> {
        let mut message = Message::async_read(opened.clone());
        let head = message.header().await.map_err(|error| reason(&error))?;
        let status = head
            .control()
            .status()
            .ok_or(ChannelError::InvalidResponse)?
            .code();
        let headers: Vec<(String, String)> = head
            .fields()
            .iter()
            .map(|field| {
                let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).into_owned();
                (text(field.name()).to_ascii_lowercase(), text(field.value()))
            })
            .collect();
        let content = headers.iter().find(|(name, _)| name == "content-size");
        let content = content
            .map(|(_, size)| size.parse().map_err(|_| ChannelError::InvalidResponse))
            .transpose()?;
        Ok(Self {
            status,
            headers,
            content,
            buffered: None,
            message,
            opened,
            ended: false,
        })
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(known, _)| known == name)
            .map(|(_, value)| value.as_str())
    }

    /// The next piece, as soon as there is one. `None` only once the service
    /// sealed the end; an answer that was cut is an error.
    pub async fn read(&mut self) -> Result<Option<Vec<u8>>, ChannelError> {
        if let Some(buffered) = self.buffered.take().filter(|bytes| !bytes.is_empty()) {
            return Ok(Some(buffered));
        }
        if self.ended {
            return Ok(None);
        }
        let mut piece = vec![0; 16 * 1024];
        loop {
            let read = self
                .message
                .body()
                .map_err(|error| reason(&error))?
                .read(&mut piece)
                .await
                .map_err(|error| reason(&error))?;
            if read == 0 {
                break;
            }
            let wanted = self.content.map_or(read, |left| left.min(read));
            self.content = self.content.map(|left| left - wanted);
            if wanted > 0 {
                piece.truncate(wanted);
                return Ok(Some(piece));
            }
        }
        self.message
            .trailer()
            .await
            .map_err(|error| reason(&error))?;
        // The final chunk is what proves that nothing was cut off.
        while self
            .opened
            .read(&mut piece)
            .await
            .map_err(|error| reason(&error))?
            > 0
        {}
        if self.content.is_some_and(|left| left > 0) {
            return Err(ChannelError::InvalidResponse);
        }
        self.ended = true;
        Ok(None)
    }

    async fn read_all(&mut self, limit: usize) -> Result<Vec<u8>, ChannelError> {
        let mut all = Vec::new();
        while let Some(piece) = self.read().await? {
            all.extend(piece);
            if all.len() > limit {
                return Err(ChannelError::InvalidResponse);
            }
        }
        Ok(all)
    }

    fn is_problem(&self) -> bool {
        media_type(self.header("content-type")) == "application/problem+json"
    }
}

type Answer = BoxStream<'static, io::Result<bytes::Bytes>>;

/// The opened bytes, shared so that they can be read past the message's end.
#[derive(Clone)]
struct Opened(Arc<StdMutex<Pin<Box<dyn AsyncRead + Send>>>>);

impl AsyncRead for Opened {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buffer: &mut [u8],
    ) -> Poll<io::Result<usize>> {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .as_mut()
            .poll_read(cx, buffer)
    }
}

/// The sealed request, where its answer goes, and that answer opened.
async fn seal(
    key: &[u8],
    plain: &[u8],
) -> Result<(Vec<u8>, oneshot::Sender<Answer>, Opened), ChannelError> {
    let failed = |_| ChannelError::UnsupportedRequest("it could not be sealed");
    let mut sealed = Vec::new();
    let mut client = ClientRequest::from_encoded_config(key)
        .and_then(|request| request.encapsulate_stream(&mut sealed))
        .map_err(failed)?;
    let written = async {
        client.write_all(plain).await?;
        client.close().await
    };
    written
        .await
        .map_err(|_| ChannelError::UnsupportedRequest("it could not be sealed"))?;
    let (answer, arrived) = oneshot::channel::<Answer>();
    let source = arrived.map_err(io::Error::other).try_flatten_stream();
    let opened = client
        .response(source.boxed().into_async_read())
        .map_err(failed)?;
    drop(client);
    Ok((
        sealed,
        answer,
        Opened(Arc::new(StdMutex::new(Box::pin(opened)))),
    ))
}

fn encode(
    request: &Request,
    authority: &str,
    credential: Option<&Credential>,
    date: i64,
) -> Result<Zeroizing<Vec<u8>>, ChannelError> {
    let mut message = Message::request(
        request.method.clone().into(),
        b"https".to_vec(),
        authority.into(),
        request.path.clone().into(),
    );
    for (name, value) in &request.headers {
        message.put_header(name.to_ascii_lowercase(), value.as_str());
    }
    let date = UNIX_EPOCH + Duration::from_millis(u64::try_from(date).unwrap_or(0));
    message.put_header("date", httpdate::fmt_http_date(date));
    if let Some(Credential { issuer, token }) = credential {
        message.put_header("authorization", format!("Bearer {}", token.as_str()));
        message.put_header("x-issuer", issuer.as_str());
    }
    message.write_content(&request.body);
    let mut plain = Zeroizing::new(Vec::new());
    message
        .write_bhttp(Mode::KnownLength, &mut *plain)
        .map_err(|_| ChannelError::UnsupportedRequest("it could not be encoded"))?;
    // RFC 9292 §3.8. The seal hides everything but the length.
    let length = padded(plain.len());
    plain.resize(length, 0);
    Ok(plain)
}

/// The size that a message of this length gets: 4 to 64 KiB, and above that
/// Padmé's, with 32 between each power of two and the next
/// (<https://petsymposium.org/popets/2019/popets-2019-0056.php>).
fn padded(length: usize) -> usize {
    if length <= 64 * 1024 {
        return length.max(4 * 1024).next_power_of_two();
    }
    let exponent = length.ilog2();
    let kept = exponent.ilog2() + 1;
    length.next_multiple_of(1 << (exponent - kept))
}

/// The first listed key of the one suite this channel speaks.
fn usable_key(list: &[u8]) -> Result<Vec<u8>, ChannelError> {
    KeyConfig::decode_list(list)
        .ok()
        .and_then(|keys| {
            keys.into_iter()
                .find(|key| key.kem() == Kem::XWing && key.symmetric() == [SUITE])
        })
        .and_then(|key| key.encode().ok())
        .ok_or_else(|| ChannelError::Attestation("the service lists no usable key".to_owned()))
}

/// How long the first byte of an answer may take: the service sends it once it
/// has the whole request, of `sent` bytes. `answerTime` of the app is the same.
fn answer_time(sent: usize) -> Duration {
    Duration::from_millis(15_000 + sent as u64 / 100)
}

/// Sends a request of `length` bytes and waits for the beginning of its answer.
async fn answer(request: reqwest::RequestBuilder, length: usize) -> Result<Response, ChannelError> {
    match tokio::time::timeout(answer_time(length), request.send()).await {
        Ok(Ok(response)) => Ok(response),
        _ => Err(ChannelError::Network),
    }
}

async fn read_plain(mut response: Response, limit: usize) -> Result<Vec<u8>, ChannelError> {
    let mut all = Vec::new();
    while let Some(piece) = response.chunk().await.map_err(|_| ChannelError::Network)? {
        all.extend_from_slice(&piece);
        if all.len() > limit {
            return Err(ChannelError::Refused(response.status().as_u16()));
        }
    }
    Ok(all)
}

/// Why an answer that had begun could not be read: it was cut, by the service
/// or the network, or it was changed on the way. `io::Error` hides what it wraps
/// from `source()`, so it is asked first.
fn reason(error: &(dyn StdError + 'static)) -> ChannelError {
    let mut cause = Some(error);
    while let Some(error) = cause {
        let cut = error.is::<reqwest::Error>()
            || matches!(error.downcast_ref(), Some(ohttp::Error::Truncated));
        if cut {
            return ChannelError::Incomplete;
        }
        cause = match error
            .downcast_ref::<io::Error>()
            .and_then(io::Error::get_ref)
        {
            Some(inner) => Some(inner),
            None => error.source(),
        };
    }
    ChannelError::InvalidResponse
}

fn problem_type(body: &[u8]) -> Option<String> {
    #[derive(Deserialize)]
    struct Problem {
        r#type: String,
    }
    serde_json::from_slice::<Problem>(body)
        .ok()
        .map(|problem| problem.r#type)
}

fn media_type(value: Option<&str>) -> String {
    let value = value.unwrap_or_default();
    value
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
}

fn parse_date(value: &str) -> Option<i64> {
    let since = httpdate::parse_http_date(value)
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?;
    i64::try_from(since.as_millis()).ok()
}

fn now() -> i64 {
    let since = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    i64::try_from(since.as_millis()).unwrap_or(i64::MAX)
}

/// TLS checked against the bundled Mozilla roots, as in the desktop app.
fn http_client() -> Result<reqwest::Client, ChannelError> {
    let roots = rustls::RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    };
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let mut tls = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|_| ChannelError::Network)?
        .with_root_certificates(roots)
        .with_no_client_auth();
    tls.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    reqwest::Client::builder()
        .use_preconfigured_tls(tls)
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .referer(false)
        .read_timeout(READ_TIMEOUT)
        .build()
        .map_err(|_| ChannelError::Network)
}

/// Runs `work` on the network's own threads, for callers without a Tokio runtime.
pub fn on_network<T: Send + 'static>(
    work: impl std::future::Future<Output = T> + Send + 'static,
) -> BoxFuture<'static, Result<T, ChannelError>> {
    static RUNTIME: OnceLock<Option<tokio::runtime::Runtime>> = OnceLock::new();
    let runtime = RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("phala-network")
            .enable_all()
            .build()
            .ok()
    });
    match runtime {
        Some(runtime) => {
            let task = runtime.spawn(work);
            Box::pin(async move { task.await.map_err(|_| ChannelError::Network) })
        }
        None => Box::pin(async { Err(ChannelError::Network) }),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn sizes_are_those_the_service_uses() {
        #[derive(serde::Deserialize)]
        struct Size {
            length: usize,
            padded: usize,
        }
        let sizes = include_str!("../../../../services/chat/fixtures/sizes.json");
        for size in serde_json::from_str::<Vec<Size>>(sizes).unwrap() {
            assert_eq!(super::padded(size.length), size.padded, "{}", size.length);
        }
    }
}
