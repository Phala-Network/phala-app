//! One instance. `phala-chat-service <settings.json>`: the file is part of the
//! measured compose, so that whoever checks the machine checks it too. From the
//! environment, which its operator can change unseen, comes only
//! `DATABASE_URL`.

use std::io::IsTerminal;
use std::net::SocketAddr;
use std::process::ExitCode;

use axum::http::HeaderValue;
use chat_service::{
    Config, GatewayRelease, IssuerConfig, IssuerKind, QuoteCheck, SourceProvenance, Timing,
};
use serde::Deserialize;
use serde_json::value::RawValue;
use sqlx::PgPool;
use sqlx::postgres::{PgConnectOptions, PgSslMode};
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
    issuers: Vec<IssuerSettings>,
    /// Web origins that may call the service.
    origins: Vec<String>,
    /// A throwaway machine whose database is beside it. Anywhere else the
    /// connection to the database must be TLS with a verified certificate.
    #[serde(default)]
    test_machine: bool,
    /// The `measurements.json` of each accepted gateway release.
    releases: Vec<Box<RawValue>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IssuerSettings {
    kind: Kind,
    identity: String,
    gateway: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Phala,
    Redpill,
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
    let path = std::env::args_os().nth(1);
    let settings = std::fs::read(path.ok_or("usage: phala-chat-service <settings.json>")?)?;
    let settings: Settings = serde_json::from_slice(&settings)?;
    let database = std::env::var("DATABASE_URL").map_err(|_| "DATABASE_URL is not set")?;
    // Their own messages could repeat the address, which holds the password.
    let mut database: PgConnectOptions = database
        .parse()
        .map_err(|_| "DATABASE_URL is not a database's address")?;
    if !settings.test_machine {
        database = database.ssl_mode(PgSslMode::VerifyFull);
    }
    let pool = PgPool::connect_with(database)
        .await
        .map_err(|_| "the database could not be reached, or did not prove itself")?;
    let releases = settings.releases.iter();
    let releases = releases.map(|release| GatewayRelease::parse(release.get().as_bytes()));
    let origins = settings.origins.iter();
    let config = Config {
        instance: settings.instance,
        instances: settings.instances,
        guest: settings.guest,
        source: settings.source,
        releases: releases.collect::<Result<_, _>>()?,
        quotes: QuoteCheck::Vendor,
        issuers: settings
            .issuers
            .into_iter()
            .map(|issuer| {
                Ok(IssuerConfig {
                    kind: match issuer.kind {
                        Kind::Phala => IssuerKind::Phala,
                        Kind::Redpill => IssuerKind::Redpill,
                    },
                    identity: issuer.identity.parse()?,
                    gateway: issuer.gateway.parse()?,
                })
            })
            .collect::<Result<_, Failure>>()?,
        origins: origins
            .map(|origin| HeaderValue::from_str(origin))
            .collect::<Result<_, _>>()?,
        timing: Timing::default(),
    };
    let router = chat_service::start(config, pool).await?;
    let listener = TcpListener::bind(settings.listen).await?;
    axum::serve(listener, router).await?;
    Ok(())
}
