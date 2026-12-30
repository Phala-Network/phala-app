//! The chat service: it runs model calls for clients that may leave, and keeps
//! their chats as ciphertext. `SPEC.md` has the design, `openapi.yaml` the API.
//!
//! An instance starts only on hardware that can prove itself, and sends nothing
//! to a gateway that did not. `examples/local.rs` runs it against stand-ins.

#[cfg(all(feature = "stand-ins", not(debug_assertions)))]
compile_error!("`stand-ins` skips a check of the hardware: it is for tests only");

mod access;
mod allowances;
mod answer;
mod crypto;
mod error;
mod gateway;
mod guest;
mod issuer;
mod job;
mod link;
mod ohttp;
mod proof;
mod registry;
mod reply;
mod request;
mod routes;
mod runs;
mod server;
mod store;
mod title;

use std::sync::Arc;
use std::time::Duration;

use aci_client::aci::types::KeyedPublicKey;
pub use aci_client::aci::types::SourceProvenance;
pub use aci_client::aci::verifier::GatewayRelease;
use aci_ohttp::OhttpGatewayKey;
use axum::{Router, http::HeaderValue};
use sqlx::postgres::{PgConnectOptions, PgListener};
use time::OffsetDateTime;
use tokio::sync::broadcast;
use tokio::time::{MissedTickBehavior, interval, sleep};
use uuid::Uuid;
use zeroize::Zeroizing;

pub use guest::GuestError;
pub use issuer::{IssuerConfig, IssuerKind};
pub use link::QuoteCheck;
pub use server::serve;

pub struct Config {
    /// This instance's public address. One process at a time uses it.
    pub instance: String,
    /// The addresses of all instances, for clients to choose from.
    pub instances: Vec<String>,
    /// Where dstack's guest agent listens.
    pub guest: String,
    /// The source this program was built from.
    pub source: SourceProvenance,
    /// The gateway releases that may see prompts.
    pub releases: Vec<GatewayRelease>,
    pub quotes: QuoteCheck,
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
    #[error("the database could not be reached, or did not prove itself")]
    Database(#[from] sqlx::Error),
    #[error("the HTTP client could not be made")]
    Http(#[from] reqwest::Error),
    #[error("this machine cannot prove itself: {0}")]
    Guest(#[from] GuestError),
    #[error("the source is not named, or no gateway release is accepted")]
    Incomplete,
    #[error("a gateway's address cannot be checked, or no accepted release lists it")]
    Gateway,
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
    database: store::Database,
    issuers: Vec<Arc<issuer::Issuer>>,
    allowances: allowances::Allowances,
    registry: registry::Registry,
    /// What answers on their way may hold.
    answers: allowances::Budget,
    /// Vaults that changed, on any instance.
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
    fn idle(pool: sqlx::PgPool, timing: Timing) -> Self {
        Self(Arc::new(State {
            config: Config {
                instance: "here".into(),
                instances: Vec::new(),
                guest: String::new(),
                source: SourceProvenance::default(),
                releases: Vec::new(),
                quotes: QuoteCheck::default(),
                issuers: Vec::new(),
                origins: Vec::new(),
                timing,
            },
            database: store::Database::new((*pool.connect_options()).clone()),
            issuers: Vec::new(),
            allowances: allowances::Allowances::default(),
            registry: registry::Registry::default(),
            answers: allowances::Budget::new(answer::ANSWER_BYTES),
            changed: broadcast::channel(1).0,
        }))
    }
}

/// Starts an instance and returns its router, for `serve`. The sealing key is made here, is
/// held in memory only, and is gone with the process.
pub async fn start(mut config: Config, database: PgConnectOptions) -> Result<Router, StartError> {
    if config.source.is_unknown() || config.releases.is_empty() {
        return Err(StartError::Incomplete);
    }
    let database = store::Database::new(database);
    // Whether it can be reached at all.
    drop(database.upkeep.acquire().await?);
    store::MIGRATOR.run(&database.upkeep).await?;
    store::interrupt_instance(&database.leases, &config.instance)
        .await
        .map_err(|_| StartError::Runs)?;
    let mut seed = Zeroizing::new([0; 32]);
    getrandom::fill(&mut seed[..]).map_err(|_| StartError::Random)?;
    let key = OhttpGatewayKey::derive("chat-e2ee", &seed)?;
    let guest = guest::Guest::connect(&config.guest).await?;
    let public = key.keyed_public_key();
    let public = KeyedPublicKey {
        key_id: public.key_id,
        algo: public.algo,
        public_key_hex: public.public_key_hex,
    };
    let proof = proof::Proof::new(guest, public, std::mem::take(&mut config.source));
    // Whoever cannot prove itself serves nobody.
    proof.try_out().await?;
    let http = gateway::client_builder().build()?;
    let releases = std::mem::take(&mut config.releases);
    let issuers = std::mem::take(&mut config.issuers)
        .into_iter()
        .map(|issuer| {
            issuer::Issuer::new(issuer, http.clone(), &releases, config.quotes).map(Arc::new)
        })
        .collect::<Option<_>>()
        .ok_or(StartError::Gateway)?;
    let instances = std::mem::take(&mut config.instances);
    let origins = std::mem::take(&mut config.origins);
    let app = App(Arc::new(State {
        config,
        issuers,
        allowances: allowances::Allowances::default(),
        registry: registry::Registry::default(),
        answers: allowances::Budget::new(answer::ANSWER_BYTES),
        changed: broadcast::channel(1024).0,
        database,
    }));
    let mut listener = PgListener::connect_with(&app.database.leases).await?;
    listener.listen(store::CHANGED).await?;
    tokio::spawn(pass_on_changes(app.clone(), listener));
    tokio::spawn(keep_leases(app.clone()));
    tokio::spawn(purge(app.clone()));
    Ok(ohttp::router(key, proof, instances, app, origins))
}

/// Service time in Unix milliseconds.
fn now_ms() -> i64 {
    (OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

async fn pass_on_changes(app: App, mut listener: PgListener) {
    loop {
        match listener.recv().await {
            Ok(note) => {
                if let Ok(vault) = note.payload().parse() {
                    // Nobody may be waiting.
                    let _ = app.changed.send(vault);
                    let held = app.registry.held_by(vault);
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
        let _ = store::purge(&app.database.upkeep).await;
        if let Ok((many_vaults, at_the_limit)) = store::unusual_people(&app.database.upkeep).await {
            tracing::info!(many_vaults, at_the_limit, "people");
        }
    }
}
