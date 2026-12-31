//! A computer for one owner. It waits blank, until somebody claims it. From then on
//! it obeys only them, and it ends when they are done.
//!
//! The owner is written into the chip's log, so the proof that every claim returns
//! says how many owners there were. Whoever claims it checks that proof before
//! anything secret is sent: that there is exactly one owner, they themselves.

#[cfg(all(feature = "stand-ins", not(debug_assertions)))]
compile_error!("`stand-ins` writes no owner into the chip's log: it is for tests only");

mod cell;
mod chip;
mod routes;
mod work;

use std::io;
use std::pin::pin;
use std::sync::{Arc, Mutex as SyncMutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aci_protocol::identity::workload_keyset_digest;
use hyper::server::conn::http1;
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::service::TowerToHyperService;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::net::TcpListener;
use tokio::sync::{Mutex, Semaphore};
use tokio::time::{Instant, sleep, timeout};
use tokio_rustls::TlsAcceptor;
use tokio_rustls::rustls::{self, ServerConfig, pki_types::PrivatePkcs8KeyDer};
use tokio_util::sync::CancellationToken;

pub use cell::Config;
pub use chip::{Chip, ChipError};

use cell::Cell;

/// Strangers can reach a blank computer. They get this much of it.
const CONNECTIONS: usize = 64;
const HANDSHAKE_TIME: Duration = Duration::from_secs(10);
const HEADER_TIME: Duration = Duration::from_secs(30);
/// For answers that are under way when the computer ends.
const LAST_TIME: Duration = Duration::from_secs(2);
/// Longer than any computer lives.
const KEY_TIME: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Debug, thiserror::Error)]
pub enum StartError {
    #[error("the box could not be prepared: {0}")]
    Cell(#[from] io::Error),
    #[error("no TLS key could be made")]
    Key(#[from] rcgen::Error),
    #[error("the TLS key cannot be used")]
    Tls(#[from] rustls::Error),
    #[error("the TLS key cannot be named in a proof")]
    Name,
}

#[derive(Clone)]
struct App(Arc<State>);

struct State {
    chip: Chip,
    /// Names the TLS key, which was made in this program's memory.
    keyset: Value,
    keyset_digest: String,
    /// The SHA-256 of the owner's secret. Held while it is written into the log.
    owner: Mutex<Option<[u8; 32]>>,
    /// One command at a time.
    cell: Arc<Mutex<Cell>>,
    last_used: SyncMutex<Instant>,
    end: CancellationToken,
}

impl std::ops::Deref for App {
    type Target = State;

    fn deref(&self) -> &State {
        &self.0
    }
}

impl State {
    fn touch(&self) {
        *self.last_used.lock().expect("the lock is never poisoned") = Instant::now();
    }

    /// Returns once the owner has asked for nothing for so long, or nobody became the
    /// owner in `blank`.
    async fn idle(&self, limit: Duration, blank: Duration) {
        loop {
            let used = *self.last_used.lock().expect("the lock is never poisoned");
            let claimed = self.owner.lock().await.is_some();
            // Whoever works holds it.
            let works = self.cell.try_lock().is_err();
            if !works && used.elapsed() >= if claimed { limit } else { blank } {
                return;
            }
            sleep(limit / 20).await;
        }
    }
}

/// A blank computer, for `serve`.
pub struct Computer {
    app: App,
    tls: TlsAcceptor,
    idle: Duration,
    blank: Duration,
}

impl Computer {
    pub async fn start(config: Config, chip: Chip) -> Result<Self, StartError> {
        let cell = Cell::new(config).await?;
        let (idle, blank) = (cell.idle(), cell.blank());
        // Nobody checks the certificate: the proof names its key.
        let made = rcgen::generate_simple_self_signed(["computer".to_owned()])?;
        let key = made.signing_key;
        let spki = hex::encode(Sha256::digest(
            rcgen::PublicKeyData::subject_public_key_info(&key),
        ));
        let secret = PrivatePkcs8KeyDer::from(key.serialize_der());
        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let tls = ServerConfig::builder_with_provider(provider)
            .with_protocol_versions(&[&rustls::version::TLS13])?
            .with_no_client_auth()
            .with_single_cert(vec![made.cert.into()], secret.into())?;
        let not_after = (SystemTime::now() + KEY_TIME).duration_since(UNIX_EPOCH);
        let not_after = not_after.map_err(|_| StartError::Name)?.as_secs();
        let keyset = json!({
            "subject": null,
            "not_after": not_after,
            "receipt_signing_keys": [],
            "e2ee_public_keys": [],
            "tls_public_keys": [{ "spki_sha256": spki }],
        });
        let keyset_digest = workload_keyset_digest(&keyset).map_err(|_| StartError::Name)?;
        let app = App(Arc::new(State {
            chip,
            keyset,
            keyset_digest,
            owner: Mutex::default(),
            cell: Arc::new(Mutex::new(cell)),
            last_used: SyncMutex::new(Instant::now()),
            end: CancellationToken::new(),
        }));
        Ok(Self {
            app,
            tls: TlsAcceptor::from(Arc::new(tls)),
            idle,
            blank,
        })
    }

    /// Serves until the owner is done or gone. After that the machine must end.
    pub async fn serve(self, listener: TcpListener) {
        let places = Arc::new(Semaphore::new(CONNECTIONS));
        tokio::select! {
            () = self.accept(&listener, &places) => {}
            () = self.app.idle(self.idle, self.blank) => tracing::info!("nobody uses it"),
            () = self.app.end.cancelled() => {}
        }
        self.app.end.cancel();
        let _ = timeout(LAST_TIME, places.acquire_many(CONNECTIONS as u32)).await;
        let _ = self.app.cell.lock().await.end().await;
    }

    async fn accept(&self, listener: &TcpListener, places: &Arc<Semaphore>) {
        let router = routes::router(self.app.clone());
        while let Ok(place) = places.clone().acquire_owned().await {
            let Ok((stream, _)) = listener.accept().await else {
                // Such as too many open files. That passes.
                sleep(Duration::from_millis(100)).await;
                continue;
            };
            let (tls, end) = (self.tls.clone(), self.app.end.clone());
            let service = TowerToHyperService::new(router.clone());
            tokio::spawn(async move {
                let _place = place;
                let Ok(Ok(stream)) = timeout(HANDSHAKE_TIME, tls.accept(stream)).await else {
                    return;
                };
                let mut connection = pin!(
                    http1::Builder::new()
                        .timer(TokioTimer::new())
                        .header_read_timeout(HEADER_TIME)
                        .serve_connection(TokioIo::new(stream), service)
                );
                // It ends in an error when the other side leaves.
                tokio::select! {
                    _ = connection.as_mut() => {}
                    () = end.cancelled() => {
                        connection.as_mut().graceful_shutdown();
                        let _ = connection.await;
                    }
                }
            });
        }
    }
}
