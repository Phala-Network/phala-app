//! The chat service: it runs model calls for clients that may leave, and keeps
//! their chats as ciphertext. `SPEC.md` has the design, `openapi.yaml` the API.
//!
//! There is no server binary yet. One that serves people must first prove its
//! hardware to them and check the gateway's; until then `examples/local.rs`
//! runs the service against stand-ins.

mod crypto;
mod error;
mod gateway;
mod issuer;
mod ohttp;
mod registry;
mod reply;
mod routes;
mod runs;
mod store;

use std::sync::Arc;
use std::time::Duration;

use aci_ohttp::OhttpGatewayKey;
use axum::{Router, http::HeaderValue};
use sqlx::{PgPool, postgres::PgListener};
use time::OffsetDateTime;
use tokio::sync::broadcast;
use tokio::time::{MissedTickBehavior, interval, sleep};
use uuid::Uuid;
use zeroize::Zeroizing;

pub use issuer::{IssuerConfig, IssuerKind};

pub struct Config {
    /// This instance's public address. One process at a time uses it.
    pub instance: String,
    pub issuers: Vec<IssuerConfig>,
    /// Web origins that may call the service.
    pub origins: Vec<HeaderValue>,
    pub timing: Timing,
}

pub struct Timing {
    /// How long a run survives an instance that says nothing.
    pub lease: Duration,
    pub renew_every: Duration,
    /// How often a reply is saved while it is written.
    pub save_every: Duration,
    pub run_limit: Duration,
    /// How long a run's events stay after its end.
    pub log_kept: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            lease: Duration::from_secs(30),
            renew_every: Duration::from_secs(8),
            save_every: Duration::from_secs(5),
            run_limit: Duration::from_secs(30 * 60),
            log_kept: Duration::from_secs(10 * 60),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum StartError {
    #[error("the database could not be prepared")]
    Migrate(#[from] sqlx::migrate::MigrateError),
    #[error("the database could not be reached")]
    Database(#[from] sqlx::Error),
    #[error("the HTTP client could not be made")]
    Http(#[from] reqwest::Error),
    #[error("no randomness for the sealing key")]
    Random,
    #[error(transparent)]
    Key(#[from] aci_ohttp::KeyDerivationError),
    #[error("runs of an earlier process could not be ended")]
    Runs,
}

#[derive(Clone)]
struct App(Arc<State>);

struct State {
    config: Config,
    pool: PgPool,
    issuers: Vec<Arc<issuer::Issuer>>,
    registry: registry::Registry,
    /// Accounts that changed, on any instance.
    changed: broadcast::Sender<Uuid>,
}

impl std::ops::Deref for App {
    type Target = State;

    fn deref(&self) -> &State {
        &self.0
    }
}

#[cfg(test)]
impl App {
    /// An instance without issuers, HTTP or background work.
    fn idle(pool: PgPool, timing: Timing) -> Self {
        Self(Arc::new(State {
            config: Config {
                instance: "here".into(),
                issuers: Vec::new(),
                origins: Vec::new(),
                timing,
            },
            pool,
            issuers: Vec::new(),
            registry: registry::Registry::default(),
            changed: broadcast::channel(1).0,
        }))
    }
}

/// Starts an instance and returns its router. The sealing key is made here, is
/// held in memory only, and is gone with the process.
pub async fn start(mut config: Config, pool: PgPool) -> Result<Router, StartError> {
    store::MIGRATOR.run(&pool).await?;
    store::interrupt_instance(&pool, &config.instance)
        .await
        .map_err(|_| StartError::Runs)?;
    let mut seed = Zeroizing::new([0; 32]);
    getrandom::fill(&mut seed[..]).map_err(|_| StartError::Random)?;
    let key = OhttpGatewayKey::derive("chat-e2ee", &seed)?;
    let http = gateway::http_client()?;
    let issuers = std::mem::take(&mut config.issuers)
        .into_iter()
        .map(|issuer| Arc::new(issuer::Issuer::new(issuer, http.clone())))
        .collect();
    let origins = std::mem::take(&mut config.origins);
    let app = App(Arc::new(State {
        config,
        issuers,
        registry: registry::Registry::default(),
        changed: broadcast::channel(1024).0,
        pool,
    }));
    let mut listener = PgListener::connect_with(&app.pool).await?;
    listener.listen(store::CHANGED).await?;
    tokio::spawn(pass_on_changes(app.clone(), listener));
    tokio::spawn(keep_leases(app.clone()));
    tokio::spawn(purge(app.clone()));
    Ok(ohttp::router(key, routes::router(app), origins))
}

/// Service time in Unix milliseconds.
fn now_ms() -> i64 {
    (OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

async fn pass_on_changes(app: App, mut listener: PgListener) {
    loop {
        match listener.recv().await {
            Ok(note) => {
                if let Ok(account) = note.payload().parse() {
                    // Nobody may be waiting.
                    let _ = app.changed.send(account);
                    let held = app.registry.held_by(account);
                    if !held.is_empty() {
                        let app = app.clone();
                        // A failure is logged where it happens. The next
                        // renewal of the leases looks again.
                        tokio::spawn(async move { runs::drop_deleted(&app, &held).await });
                    }
                }
            }
            // The listener connects again by itself. Who waits looks again soon.
            Err(_) => sleep(Duration::from_secs(1)).await,
        }
    }
}

async fn keep_leases(app: App) {
    let mut tick = interval(app.config.timing.renew_every);
    tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        tick.tick().await;
        // A failure is logged where it happens, and the next turn tries again.
        let _ = runs::keep_leases(&app).await;
    }
}

async fn purge(app: App) {
    let mut tick = interval(Duration::from_secs(60 * 60));
    loop {
        tick.tick().await;
        let _ = store::purge(&app.pool).await;
    }
}
