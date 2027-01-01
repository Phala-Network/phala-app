//! The machine that this program runs on: its proof, its log, and its end.

use std::io;
use std::time::Duration;

use reqwest::Client;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::process::Command;

const TIME: Duration = Duration::from_secs(15);
/// The name of the entry in the chip's log that says whose machine this is.
const OWNER: &str = "sandbox-owner";

#[derive(Debug, thiserror::Error)]
pub enum ChipError {
    #[error("the guest agent did not answer")]
    Agent(#[from] reqwest::Error),
    #[error("the machine refused: {0}")]
    Machine(#[from] io::Error),
}

pub struct Chip {
    agent: Client,
    /// What was measured at boot. It does not change.
    compose: String,
}

impl Chip {
    /// dstack's guest agent at this Unix socket (`dstack.guest.v1`).
    pub async fn connect(socket: &str) -> Result<Self, ChipError> {
        #[derive(Deserialize)]
        struct Info {
            app_compose: String,
        }
        let agent = Client::builder()
            .unix_socket(socket)
            .timeout(TIME)
            .build()?;
        let info = ask(&agent, "v1/Info", json!({})).await?;
        let Info { app_compose } = info.json().await?;
        Ok(Self {
            agent,
            compose: app_compose,
        })
    }

    pub fn compose(&self) -> &str {
        &self.compose
    }

    /// The machine's attestation over 64 bytes of our choice, in hex. Whoever wants
    /// the proof reads it.
    pub async fn attest(&self, report_data: [u8; 64]) -> Result<String, ChipError> {
        #[derive(Deserialize)]
        struct Attest {
            attestation: String,
        }
        let question = json!({ "report_data": hex::encode(report_data) });
        let answer = ask(&self.agent, "v1/Attest", question).await?;
        let Attest { attestation } = answer.json().await?;
        Ok(attestation)
    }

    /// Writes the owner into the chip's log. Nothing can take that back before the
    /// machine ends.
    #[cfg(not(feature = "stand-ins"))]
    pub async fn write_owner(&self, owner: &[u8; 32]) -> Result<(), ChipError> {
        // dstack 0.6 has no call for it, only this program of the machine itself.
        let owner = hex::encode(owner);
        let entry = ["extend", "--event", OWNER, "--payload", &owner];
        Ok(on_machine("dstack-util", &entry).await?)
    }

    #[cfg(feature = "stand-ins")]
    pub async fn write_owner(&self, owner: &[u8; 32]) -> Result<(), ChipError> {
        let entry = json!({ "event": OWNER, "payload": hex::encode(owner) });
        ask(&self.agent, "stand-in/extend", entry).await?;
        Ok(())
    }

    /// Without the notice the host takes it for a crash, and starts the machine again.
    /// dstack's guest agent does the same when it is told to shut down.
    pub async fn power_off() -> Result<(), ChipError> {
        let notice = [
            "notify-host",
            "-e",
            "shutdown.progress",
            "-d",
            "powering off",
        ];
        if let Err(error) = on_machine("dstack-util", &notice).await {
            tracing::warn!(%error, "the host may start this machine again");
        }
        Ok(on_machine("systemctl", &["poweroff"]).await?)
    }
}

async fn ask(agent: &Client, path: &str, question: Value) -> reqwest::Result<reqwest::Response> {
    let request = agent.post(format!("http://dstack/{path}")).json(&question);
    request.send().await?.error_for_status()
}

/// Runs a program of the machine, outside this container.
async fn on_machine(program: &str, arguments: &[&str]) -> io::Result<()> {
    let mut command = Command::new("nsenter");
    command.args(["-t", "1", "-m", "-u", "-i", "-n", "-p", "--", program]);
    let status = command.args(arguments).kill_on_drop(true).status();
    let status = tokio::time::timeout(TIME, status).await??;
    if status.success() {
        Ok(())
    } else {
        Err(io::Error::other(format!("{program} ended with {status}")))
    }
}
