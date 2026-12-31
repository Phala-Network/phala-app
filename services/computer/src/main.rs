//! `phala-computer`: serves its one owner on port 8443, then switches the machine
//! off. It has no settings: whoever checks the image has checked everything.

use std::process::ExitCode;
use std::time::Duration;

use phala_computer::{Chip, Computer, Config};
use tokio::net::TcpListener;

#[tokio::main]
async fn main() -> ExitCode {
    // Other crates could log what they handle.
    tracing_subscriber::fmt().with_ansi(false).init();
    match serve().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(failure) => {
            tracing::error!(%failure, "this computer ended");
            ExitCode::FAILURE
        }
    }
}

async fn serve() -> Result<(), Box<dyn std::error::Error>> {
    let config = Config {
        runsc: "/opt/gvisor/runsc".into(),
        root: "/opt/box".into(),
        workspace: "/workspace".into(),
        state: "/run/computer".into(),
        idle: Duration::from_secs(3 * 60),
        blank: Duration::from_secs(24 * 60 * 60),
    };
    let computer = Computer::start(config, Chip::connect("/var/run/dstack.sock").await?).await?;
    let ended = computer.serve(TcpListener::bind("0.0.0.0:8443").await?);
    ended.await;
    // Nobody may use it again, whatever starts this program anew.
    Ok(Chip::power_off().await?)
}
