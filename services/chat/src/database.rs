//! The way to a database on machines of our own (database/README.md).
//!
//! One of them leads, and only that one takes writes. They are reached through the platform's
//! gateway, which finds a machine by the name in TLS and so needs TLS from the first byte.
//! sqlx begins without. So the connections of this process end at an address that only it can
//! reach, and from there go on through TLS to the machine that leads at that moment. Its
//! certificate has to come from the one authority that the measured settings name: no public
//! one, the gateway's included, can pass for the database.

use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use reqwest::{Certificate, Client, StatusCode};
use serde::Deserialize;
use sqlx::postgres::{PgConnectOptions, PgSslMode};
use tokio::io::copy_bidirectional;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio::task::JoinSet;
use tokio::time::{Instant, sleep, timeout};
use tokio_rustls::TlsConnector;
use tokio_rustls::rustls::pki_types::{CertificateDer, ServerName, pem::PemObject};
use tokio_rustls::rustls::{ClientConfig, RootCertStore, crypto::aws_lc_rs};

use crate::gateway::read;

/// How often the machines are asked who leads.
const ASK_EVERY: Duration = Duration::from_secs(2);
const ANSWER_TIME: Duration = Duration::from_secs(3);
/// One that has not answered for so long is given up, and its connections with it. It has
/// stepped back by itself by the time another one leads.
const SILENCE: Duration = Duration::from_secs(15);
const CONNECT_TIME: Duration = Duration::from_secs(5);

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DatabaseMachines {
    pub machines: Vec<DatabaseMachine>,
    /// The certificate of our own authority, in PEM.
    pub authority: String,
}

/// Each `host:port`.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DatabaseMachine {
    pub postgres: String,
    /// Patroni, which knows who leads.
    pub patroni: String,
}

#[derive(Debug, thiserror::Error)]
pub enum DatabaseError {
    #[error("the authority of the database's certificates is none")]
    Authority,
    #[error("the address of a machine of the database is none")]
    Address,
    #[error("no way to the database could be opened")]
    Local,
}

/// Opens the way. What is left of `options` is who connects, and to which database.
pub async fn through(
    machines: DatabaseMachines,
    options: PgConnectOptions,
) -> Result<PgConnectOptions, DatabaseError> {
    let authority = CertificateDer::from_pem_slice(machines.authority.as_bytes())
        .map_err(|_| DatabaseError::Authority)?;
    let asking = Client::builder()
        .no_proxy()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(ANSWER_TIME)
        .tls_certs_only([Certificate::from_der(&authority).map_err(|_| DatabaseError::Authority)?])
        .build()
        .map_err(|_| DatabaseError::Authority)?;
    let mut roots = RootCertStore::empty();
    roots.add(authority).map_err(|_| DatabaseError::Authority)?;
    let provider = Arc::new(aws_lc_rs::default_provider());
    let mut tls = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|_| DatabaseError::Authority)?
        .with_root_certificates(roots)
        .with_no_client_auth();
    // Postgres takes TLS from the first byte only from who asks for it by this name.
    tls.alpn_protocols = vec![b"postgresql".to_vec()];
    let tls = TlsConnector::from(Arc::new(tls));

    let mut targets = Vec::new();
    let mut questions = Vec::new();
    for machine in machines.machines {
        let (host, _) = machine
            .postgres
            .rsplit_once(':')
            .ok_or(DatabaseError::Address)?;
        let name = ServerName::try_from(host.to_owned()).map_err(|_| DatabaseError::Address)?;
        questions.push(format!("https://{}/primary", machine.patroni));
        targets.push((machine.postgres, name));
    }

    let local = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .map_err(|_| DatabaseError::Local)?;
    let address: SocketAddr = local.local_addr().map_err(|_| DatabaseError::Local)?;
    let (tell, leads) = watch::channel(None);
    tokio::spawn(follow(asking, questions, tell));
    tokio::spawn(async move {
        loop {
            let Ok((near, _)) = local.accept().await else {
                sleep(Duration::from_millis(100)).await;
                continue;
            };
            let (tls, targets, leads) = (tls.clone(), targets.clone(), leads.clone());
            tokio::spawn(async move {
                // Whoever waits at the other end sees the connection close, and tries again.
                let _ = carry(near, tls, &targets, leads).await;
            });
        }
    });
    Ok(options
        .host(&address.ip().to_string())
        .port(address.port())
        .ssl_mode(PgSslMode::Disable))
}

#[derive(Deserialize)]
struct Leading {
    timeline: u64,
}

/// Keeps asking who leads. A standby and a machine that is cut off from the others say no.
async fn follow(client: Client, questions: Vec<String>, tell: watch::Sender<Option<usize>>) {
    let mut heard = Instant::now();
    while !tell.is_closed() {
        let mut answers = JoinSet::new();
        for (machine, question) in questions.iter().enumerate() {
            let asked = client.get(question).send();
            answers.spawn(async move {
                let answer = asked.await.ok()?;
                if answer.status() != StatusCode::OK {
                    return None;
                }
                let state: Leading =
                    serde_json::from_slice(&read(answer, 65536).await.ok()?).ok()?;
                Some((state.timeline, machine))
            });
        }
        let now = *tell.borrow();
        let mut next = None;
        while let Some(answer) = answers.join_next().await {
            // Two may say so for a moment, while the older one has not noticed yet. Each
            // change of who leads begins a new timeline.
            next = next.max(answer.ok().flatten());
        }
        let next = next.map(|(_, machine)| machine);
        if next.is_some() {
            heard = Instant::now();
        }
        if next != now && (next.is_some() || heard.elapsed() > SILENCE) {
            tracing::info!(machine = next, "the database is led by another machine");
            tell.send_replace(next);
        }
        sleep(ASK_EVERY).await;
    }
}

async fn carry(
    mut near: TcpStream,
    tls: TlsConnector,
    targets: &[(String, ServerName<'static>)],
    mut leads: watch::Receiver<Option<usize>>,
) -> std::io::Result<()> {
    let connected = timeout(CONNECT_TIME, async {
        let machine = (*leads.wait_for(Option::is_some).await.ok()?)?;
        let (address, name) = &targets[machine];
        let far = TcpStream::connect(address).await.ok()?;
        far.set_nodelay(true).ok()?;
        let far = tls.connect(name.clone(), far).await.ok()?;
        Some((machine, far))
    });
    let Ok(Some((machine, mut far))) = connected.await else {
        return Ok(());
    };
    near.set_nodelay(true)?;
    tokio::select! {
        done = copy_bidirectional(&mut near, &mut far) => done.map(drop),
        _ = leads.wait_for(|leading| *leading != Some(machine)) => Ok(()),
    }
}
