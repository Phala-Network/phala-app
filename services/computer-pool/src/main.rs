//! `phala-computer-pool <settings.json>`. From the environment come the secrets
//! `PHALA_CLOUD_API_KEY` and `DATABASE_URL`.

use std::process::ExitCode;
use std::time::Duration;

use computer_pool::{API, Address, Error, Platform, Pool, Settings, Timing, visitor};
use sqlx::postgres::{PgConnectOptions, PgSslMode};
use sqlx::{ConnectOptions, PgConnection};
use tokio::signal::unix::{SignalKind, signal};
use tokio::time::{sleep, timeout};

const EVERY: Duration = Duration::from_secs(10);
/// Longer than any round takes, unless the database's connection hangs.
const ROUND: Duration = Duration::from_secs(15 * 60);

type Failure = Box<dyn std::error::Error>;

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    tracing_subscriber::fmt().with_ansi(false).init();
    match serve().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(failure) => {
            tracing::error!(%failure, "this program ended");
            ExitCode::FAILURE
        }
    }
}

async fn serve() -> Result<(), Failure> {
    let path = std::env::args_os().nth(1);
    let settings = std::fs::read(path.ok_or("usage: phala-computer-pool <settings.json>")?)?;
    let settings: Settings = serde_json::from_slice(&settings)?;
    settings.check()?;
    let key = std::env::var("PHALA_CLOUD_API_KEY").map_err(|_| "PHALA_CLOUD_API_KEY is not set")?;
    let database = std::env::var("DATABASE_URL").map_err(|_| "DATABASE_URL is not set")?;
    // Their own messages could repeat the address, which holds the password.
    let database: PgConnectOptions = database
        .parse()
        .map_err(|_| "DATABASE_URL is not a database's address")?;
    // Only one on this machine itself, as in a test, may do without TLS.
    let database = match database.get_host() {
        "localhost" | "127.0.0.1" => database,
        _ => database.ssl_mode(PgSslMode::VerifyFull),
    };
    // So that the database soon frees the lock of a program that vanished.
    let database = database.options([("tcp_keepalives_idle", "60")]);
    let mut terminated = signal(SignalKind::terminate())?;
    tokio::select! {
        _ = terminated.recv() => Ok(()),
        ended = work(&settings, &key, &database) => ended,
    }
}

/// For good. After a fault of the database it begins anew, as its lock is gone then.
async fn work(settings: &Settings, key: &str, database: &PgConnectOptions) -> Result<(), Failure> {
    loop {
        match timeout(ROUND, database.connect()).await {
            Ok(Ok(connection)) => keep(settings, key, connection).await?,
            Ok(Err(error)) => tracing::warn!(%error, "no database"),
            Err(_) => tracing::warn!("the database does not answer"),
        }
        sleep(EVERY).await;
    }
}

async fn keep(settings: &Settings, key: &str, database: PgConnection) -> Result<(), Failure> {
    let platform = Platform::new(API, key, &settings.app)?;
    let address: Address = Box::new(|machine| machine.address(443));
    let visitor = (visitor().build()?, address);
    let pool = Pool::new(
        settings.clone(),
        Timing::default(),
        platform,
        visitor,
        database,
    );
    let mut pool = match timeout(ROUND, pool).await {
        Err(_) => return Ok(()),
        Ok(Ok(Some(pool))) => pool,
        Ok(Ok(None)) => {
            tracing::info!("another program is at work");
            return Ok(());
        }
        Ok(Err(error)) => {
            tracing::warn!(%error, "no database");
            return Ok(());
        }
    };
    tracing::info!(settings.app, settings.ready, settings.max, "works");
    loop {
        let Ok(done) = timeout(ROUND, pool.round()).await else {
            tracing::warn!("the round took too long, begins anew");
            return Ok(());
        };
        match done {
            Ok(()) => {}
            Err(error @ Error::Database(_)) => {
                tracing::warn!(%error, "begins anew");
                return Ok(());
            }
            Err(error @ (Error::Settings(_) | Error::Unclear { .. })) => {
                tracing::error!(%error, "nothing was done")
            }
            Err(error) => tracing::warn!(%error, "the round broke off"),
        }
        sleep(EVERY).await;
    }
}
