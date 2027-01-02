//! One instance. `phala-chat-service <settings.json>`: the file is part of the
//! measured compose, so that whoever checks the machine checks it too. From the
//! environment, which its operator can change unseen, come only the secrets
//! `DATABASE_PASSWORD`, `SEARCH_KEY`, the key of the search provider, and `PUSH_KEY`, which
//! says to push services who sends.

use std::io::IsTerminal;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::ExitCode;

use axum::http::HeaderValue;
use chat_service::{
    ComputerConfig, Config, DatabaseSettings, GatewayRelease, GuestSettings, ISSUERS,
    PROVIDER_ADDRESS, PushConfig, PushServices, QuoteCheck, ReleaseList, ReleaseSource,
    SearchConfig, SourceProvenance, Timing,
};
use serde::Deserialize;
use serde_json::value::RawValue;
use sqlx::postgres::PgConnectOptions;
use tokio::net::TcpListener;
use tracing_subscriber::{filter::Targets, layer::SubscriberExt, util::SubscriberInitExt};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    listen: SocketAddr,
    /// This instance's public address, and those of all.
    instance: String,
    instances: Vec<String>,
    /// The socket of dstack's guest agent.
    guest: String,
    source: SourceProvenance,
    /// The API root of the gateway.
    gateway: String,
    /// Without one the service turns no speech into text.
    transcription_model: Option<String>,
    /// Without it no run may search the web.
    search: Option<SearchSettings>,
    /// Without it no run may use a computer.
    computer: Option<ComputerSettings>,
    /// Set once every instance knows runs with a limit of their own (deploy/README.md).
    #[serde(default)]
    limited_runs: bool,
    /// Advertise document editing after all clients understand the records.
    #[serde(default)]
    documents: bool,
    #[serde(default)]
    document_writes: bool,
    #[serde(default)]
    folder: Vec<chat_service::FolderBatch>,
    /// Without it no device is told of a reply while it is closed.
    push: Option<PushSettings>,
    /// Web origins that may call the service.
    origins: Vec<String>,
    /// The web origin of the page that reads shared chats. Without it nobody shares.
    share_page: Option<String>,
    /// Needed by all but a throwaway machine. The password is in `DATABASE_PASSWORD`.
    database: Option<DatabaseSettings>,
    /// For a trial: only whoever once gave the code may use the service.
    guests: Option<GuestSettings>,
    /// A throwaway machine: `DATABASE_URL` says which database it uses, beside
    /// it or anywhere, and it may name gateway releases itself.
    #[serde(default)]
    test_machine: bool,
    gateway_releases: Accepted,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
enum Accepted {
    /// Those of the signed release list.
    List {
        url: String,
        /// The root metadata, as it was when this program was released.
        root: Box<RawValue>,
        /// A directory that outlives the process.
        state: PathBuf,
    },
    /// The `measurements.json` of each.
    Named(Vec<Box<RawValue>>),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SearchSettings {
    /// How often a person may search in a day.
    per_day: i32,
    /// Existing search deployments also offer the pages a user links.
    links: Option<bool>,
    /// How many steps of a deep research a person may have in a day. None without it.
    #[serde(default)]
    research_steps: i32,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PushSettings {
    /// Whom a push service may write to: a `mailto:` or `https:` address.
    contact: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ComputerSettings {
    /// The `measurements.json` that every computer must match.
    release: Box<RawValue>,
}

type Failure = Box<dyn std::error::Error>;

#[tokio::main]
async fn main() -> ExitCode {
    // Other crates could log what they handle.
    tracing_subscriber::registry()
        .with(tracing_subscriber::fmt::layer().with_ansi(std::io::stdout().is_terminal()))
        .with(Targets::new().with_target("chat_service", tracing::Level::INFO))
        .init();
    match serve().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(failure) => {
            eprintln!("{failure}");
            ExitCode::FAILURE
        }
    }
}

async fn serve() -> Result<(), Failure> {
    chat_service::check_open_files()?;
    let path = std::env::args_os().nth(1);
    let settings = std::fs::read(path.ok_or("usage: phala-chat-service <settings.json>")?)?;
    let settings: Settings = serde_json::from_slice(&settings)?;
    let (database, identity) = match settings.database {
        Some(at) => {
            let password = std::env::var("DATABASE_PASSWORD");
            let password = password.map_err(|_| "DATABASE_PASSWORD is not set")?;
            let options = chat_service::connect_to(&at, &password).await?;
            (options, Some(at.identity))
        }
        None if settings.test_machine => {
            let url = std::env::var("DATABASE_URL").map_err(|_| "DATABASE_URL is not set")?;
            // Their own messages could repeat the address, which holds the password.
            let options: PgConnectOptions = url
                .parse()
                .map_err(|_| "DATABASE_URL is not a database's address")?;
            (options, None)
        }
        None => return Err("the settings name no database".into()),
    };
    let releases = match settings.gateway_releases {
        Accepted::List { url, root, state } => ReleaseSource::List(ReleaseList {
            url,
            root: root.get().into(),
            state,
        }),
        Accepted::Named(releases) if settings.test_machine => {
            let releases = releases.iter();
            let releases = releases.map(|release| GatewayRelease::parse(release.get().as_bytes()));
            ReleaseSource::Fixed(releases.collect::<Result<_, _>>()?)
        }
        Accepted::Named(_) => {
            return Err("only a test machine names gateway releases itself".into());
        }
    };
    let search = match settings.search {
        Some(SearchSettings {
            per_day,
            links,
            research_steps,
        }) => Some(SearchConfig {
            address: PROVIDER_ADDRESS.parse()?,
            key: std::env::var("SEARCH_KEY")
                .map_err(|_| "SEARCH_KEY is not set")?
                .into(),
            per_day,
            links: links.unwrap_or(true),
            research_steps,
        }),
        None => None,
    };
    let computer = match settings.computer {
        Some(ComputerSettings { release }) => Some(ComputerConfig {
            release: GatewayRelease::parse(release.get().as_bytes())?,
            quotes: QuoteCheck::Vendor,
        }),
        None => None,
    };
    let push = match settings.push {
        Some(PushSettings { contact }) => Some(PushConfig {
            key: std::env::var("PUSH_KEY")
                .map_err(|_| "PUSH_KEY is not set")?
                .into(),
            contact,
            services: PushServices::Known,
        }),
        None => None,
    };
    let origins = settings.origins.iter();
    let config = Config {
        identity,
        guests: settings.guests,
        instance: settings.instance,
        instances: settings.instances,
        guest: settings.guest,
        source: settings.source,
        releases,
        quotes: QuoteCheck::Vendor,
        gateway: settings.gateway.parse()?,
        issuers: ISSUERS
            .into_iter()
            .map(|(kind, identity)| Ok((kind, identity.parse()?)))
            .collect::<Result<_, Failure>>()?,
        transcription_model: settings.transcription_model,
        search,
        computer,
        limited_runs: settings.limited_runs,
        documents: settings.documents,
        document_writes: settings.document_writes,
        folder: settings.folder,
        push,
        origins: origins
            .map(|origin| HeaderValue::from_str(origin))
            .collect::<Result<_, _>>()?,
        share_page: settings
            .share_page
            .map(|page| HeaderValue::from_str(&page))
            .transpose()?,
        timing: Timing::default(),
    };
    let instance = chat_service::start(config, database).await?;
    let listener = TcpListener::bind(settings.listen).await?;
    Ok(chat_service::serve(listener, instance).await?)
}
