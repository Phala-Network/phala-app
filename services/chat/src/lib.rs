//! The chat service: it runs model calls for clients that may leave, and keeps
//! their chats as ciphertext. `SPEC.md` has the design, `openapi.yaml` the API.
//!
//! An instance starts only on hardware that can prove itself, and sends nothing
//! to a gateway that did not.

#[cfg(all(feature = "stand-ins", not(debug_assertions)))]
compile_error!("`stand-ins` skips a check of the hardware: it is for tests only");

mod access;
mod allowances;
mod answer;
mod compaction;
mod computer;
mod crypto;
mod database;
mod error;
mod folder;
pub use folder::Batch as FolderBatch;
mod gateway;
mod guest;
mod guests;
mod issuer;
mod job;
mod link;
mod ohttp;
mod page;
mod proof;
mod push;
mod registry;
mod releases;
mod reply;
mod request;
mod research;
mod routes;
mod runs;
mod search;
mod server;
mod shares;
mod sizes;
mod store;
mod title;
mod tools;
mod transcription;
mod workspace;

use std::sync::{Arc, Mutex};
use std::time::Duration;

pub use aci_client::aci::release_list::ReleaseList;
use aci_client::aci::types::KeyedPublicKey;
pub use aci_client::aci::types::SourceProvenance;
pub use aci_client::aci::verifier::GatewayRelease;
use aci_ohttp::OhttpGatewayKey;
use axum::{Router, http::HeaderValue};
use reqwest::Url;
use sqlx::postgres::{PgConnectOptions, PgListener};
use time::OffsetDateTime;
use tokio::sync::broadcast;
use tokio::time::{MissedTickBehavior, interval, sleep};
use tokio_util::task::TaskTracker;
use uuid::Uuid;
use zeroize::Zeroizing;

pub use database::{DatabaseError, DatabaseIdentity, DatabaseSettings, connect_to};
pub use guest::GuestError;
pub use guests::GuestSettings;
pub use issuer::{ISSUERS, IssuerKind};
pub use link::QuoteCheck;
pub use push::{PushConfig, PushServices};
pub use releases::ReleaseSource;
pub use search::{PROVIDER_ADDRESS, SearchConfig};
pub use server::{check_open_files, serve};
/// One round of the upkeep, for tests.
#[doc(hidden)]
pub use store::purge;

use releases::Releases;

pub struct Config {
    /// Which database it has to be, and then one that answers a commit only once a second
    /// machine has it. Without one, any will do.
    pub identity: Option<DatabaseIdentity>,
    /// For a trial. Without it everybody with an account may use the service.
    pub guests: Option<GuestSettings>,
    /// This instance's public address. One process at a time uses it.
    pub instance: String,
    /// The addresses of all instances, for clients to choose from.
    pub instances: Vec<String>,
    /// Where dstack's guest agent listens.
    pub guest: String,
    /// The source this program was built from.
    pub source: SourceProvenance,
    /// The gateway releases that may see prompts.
    pub releases: ReleaseSource,
    pub quotes: QuoteCheck,
    /// The API root of the gateway, over `https`. It takes the credentials of
    /// every issuer.
    pub gateway: Url,
    /// `ISSUERS`, or stand-ins.
    pub issuers: Vec<(IssuerKind, Url)>,
    /// Turns recordings into text, by its id at the gateway. Without one the
    /// service does not offer it.
    pub transcription_model: Option<String>,
    /// Without it no run may search the web.
    pub search: Option<SearchConfig>,
    /// Without it no run may use a computer.
    pub computer: Option<ComputerConfig>,
    /// Whether clients are told that a run may have a limit of its own. It is kept in any
    /// case, but an instance from before it would count such runs as messages.
    pub limited_runs: bool,
    /// Offer documents beside chats.
    pub documents: bool,
    pub document_writes: bool,
    pub folder: Vec<FolderBatch>,
    /// Without it no closed device is told of anything.
    pub push: Option<PushConfig>,
    /// Web origins that may call the service.
    pub origins: Vec<HeaderValue>,
    /// The web origin of the page that reads shared chats. Without one there are none.
    pub share_page: Option<HeaderValue>,
    pub timing: Timing,
}

/// The computers that runs may use.
pub struct ComputerConfig {
    /// Every one must be of this release.
    pub release: GatewayRelease,
    pub quotes: QuoteCheck,
}

pub struct Timing {
    /// How long a run survives an instance that says nothing.
    pub lease: Duration,
    pub renew_every: Duration,
    /// How often a reply is saved while it is written.
    pub save_every: Duration,
    /// How long a run waits for a blank computer.
    pub computer_within: Duration,
    pub folder_within: Duration,
    /// How long a device in front of its user has to ask for what is new, before all are told.
    pub notice_after: Duration,
    /// How long a run's events stay after its end.
    pub log_kept: Duration,
    /// How long an instance that is asked to end lets its runs go on.
    pub stop_within: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            lease: Duration::from_secs(30),
            renew_every: Duration::from_secs(8),
            save_every: Duration::from_secs(5),
            computer_within: Duration::from_secs(10),
            folder_within: Duration::from_secs(120),
            notice_after: Duration::from_secs(5),
            log_kept: Duration::from_secs(10 * 60),
            // dstack's machine gives all containers together 90 s.
            stop_within: Duration::from_secs(75),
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
    #[error("the source is not named")]
    Incomplete,
    #[error("the gateway's address is not one that can be checked")]
    Gateway,
    #[error(transparent)]
    Push(#[from] push::PushConfigError),
    #[error("the computer's release is one of something else")]
    Computer,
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
    /// This instance's public address.
    instance: String,
    timing: Timing,
    database: store::Database,
    guests: Option<guests::Guests>,
    gateway: gateway::Gateway,
    issuers: Vec<issuer::Issuer>,
    transcription_model: Option<String>,
    search: Option<search::Search>,
    computers: Option<computer::Computers>,
    limited_runs: bool,
    documents: bool,
    document_writes: bool,
    folder: Vec<FolderBatch>,
    push: Option<push::Push>,
    /// Notices that wait or are on their way.
    notices: TaskTracker,
    allowances: allowances::Allowances,
    registry: registry::Registry,
    /// What answers on their way may hold.
    answers: allowances::Budget,
    share_page: Option<HeaderValue>,
    readers: shares::Readers,
    /// Vaults that changed, on any instance.
    changed: broadcast::Sender<Uuid>,
    stage: Mutex<Stage>,
}

/// Where an instance is in its life. It starts runs only while it is open.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Stage {
    Open,
    /// An operator marked it in the database, and may take that back.
    Draining,
    /// The process was asked to end.
    Ending,
}

impl State {
    fn is_open(&self) -> bool {
        *self.stage.lock().expect("the lock is never poisoned") == Stage::Open
    }

    fn enter(&self, stage: Stage) {
        let mut now = self.stage.lock().expect("the lock is never poisoned");
        if *now != stage && *now != Stage::Ending {
            tracing::info!(?stage, "this instance");
            *now = stage;
        }
    }
}

impl std::ops::Deref for App {
    type Target = State;

    fn deref(&self) -> &State {
        &self.0
    }
}

#[cfg(test)]
impl App {
    /// An instance without issuers or background work. No release lists its gateway.
    fn idle(pool: sqlx::PgPool, timing: Timing) -> Self {
        let gateway = "https://gateway.invalid/v1".parse().unwrap();
        let link = link::Link::new(gateway, Releases::default(), QuoteCheck::Vendor);
        Self(Arc::new(State {
            instance: "here".into(),
            timing,
            guests: None,
            database: store::Database::new((*pool.connect_options()).clone(), None),
            gateway: gateway::Gateway::new(link.unwrap()),
            issuers: Vec::new(),
            transcription_model: None,
            search: None,
            computers: None,
            limited_runs: false,
            documents: false,
            document_writes: false,
            folder: vec![],
            push: None,
            notices: TaskTracker::new(),
            allowances: allowances::Allowances::default(),
            registry: registry::Registry::default(),
            answers: allowances::Budget::new(answer::ANSWER_BYTES),
            share_page: None,
            readers: shares::Readers::default(),
            changed: broadcast::channel(1).0,
            stage: Mutex::new(Stage::Open),
        }))
    }
}

/// An instance that has proven itself, for `serve`.
pub struct Instance {
    app: App,
    router: Router,
}

/// Starts an instance. The sealing key is made here, is held in memory only, and
/// is gone with the process.
pub async fn start(config: Config, database: PgConnectOptions) -> Result<Instance, StartError> {
    if config.source.is_unknown() {
        return Err(StartError::Incomplete);
    }
    let database = store::Database::new(database, config.identity);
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
    let proof = proof::Proof::new(guest, public, config.source);
    // Whoever cannot prove itself serves nobody.
    proof.try_out().await?;
    let http = gateway::client_builder().build()?;
    let releases = Releases::start(config.releases).await;
    let issuers = config
        .issuers
        .into_iter()
        .map(|(kind, identity)| issuer::Issuer::new(kind, identity, http.clone()))
        .collect();
    let computers = config
        .computer
        .map(|computer| computer::Computers::new(computer.release, computer.quotes))
        .transpose()?;
    let push = config.push.map(push::Push::new).transpose()?;
    let link = link::Link::new(config.gateway, releases.clone(), config.quotes);
    let app = App(Arc::new(State {
        instance: config.instance,
        timing: config.timing,
        guests: config.guests.map(guests::Guests::new),
        gateway: gateway::Gateway::new(link.ok_or(StartError::Gateway)?),
        issuers,
        transcription_model: config.transcription_model,
        search: config
            .search
            .map(|search| search::Search::new(search, http)),
        computers,
        limited_runs: config.limited_runs,
        documents: config.documents,
        document_writes: config.document_writes,
        folder: config.folder,
        push,
        notices: TaskTracker::new(),
        allowances: allowances::Allowances::default(),
        registry: registry::Registry::default(),
        answers: allowances::Budget::new(answer::ANSWER_BYTES),
        share_page: config.share_page,
        readers: shares::Readers::default(),
        changed: broadcast::channel(1024).0,
        stage: Mutex::new(Stage::Open),
        database,
    }));
    let mut listener = PgListener::connect_with(&app.database.leases).await?;
    listener
        .listen_all([store::READY, store::CHANGED, store::SEEN])
        .await?;
    tokio::spawn(pass_on_changes(app.clone(), listener));
    tokio::spawn(keep_leases(app.clone()));
    tokio::spawn(each_minute(app.clone()));
    tokio::spawn(hourly(app.clone(), releases));
    let router = ohttp::router(key, proof, config.instances, app.clone(), config.origins);
    Ok(Instance { app, router })
}

/// Service time in Unix milliseconds.
fn now_ms() -> i64 {
    (OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

/// The same in Unix seconds.
fn now() -> u64 {
    OffsetDateTime::now_utc().unix_timestamp().unsigned_abs()
}

async fn pass_on_changes(app: App, mut listener: PgListener) {
    loop {
        match listener.recv().await {
            Ok(note) => {
                if note.channel() != store::CHANGED {
                    if let Some(change) = store::read_name(note.payload()) {
                        push::hear(&app, note.channel() == store::SEEN, change);
                    }
                } else if let Ok(vault) = note.payload().parse() {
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
    let mut tick = interval(app.timing.renew_every);
    tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        tick.tick().await;
        // A failure is logged where it happens, and the next turn tries again.
        let _ = runs::keep_leases(&app).await;
    }
}

async fn each_minute(app: App) {
    let mut tick = interval(Duration::from_secs(60));
    tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        tick.tick().await;
        // A failure is logged where it happens, and the next turn tries again.
        let _ = store::purge_run_files(&app.database.requests).await;
    }
}

async fn hourly(app: App, releases: Releases) {
    let mut tick = interval(Duration::from_secs(60 * 60));
    loop {
        tick.tick().await;
        let (expires_in_hours, signed_for_hours) = releases.hours_left();
        tracing::info!(expires_in_hours, signed_for_hours, "release list");
        let _ = store::purge(&app.database.upkeep).await;
        if let Ok((many_vaults, at_the_limit)) = store::unusual_people(&app.database.upkeep).await {
            tracing::info!(many_vaults, at_the_limit, "people");
        }
    }
}
