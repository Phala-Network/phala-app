//! The way to the database in production (database/README.md): one machine, named in the
//! measured settings together with who it has to be.
//!
//! The platform's gateway finds a machine by the name in TLS and so needs TLS from the first
//! byte, with which sqlx cannot begin. So sqlx speaks to an address that only this process can
//! reach, and from there each connection goes on through TLS to that machine. Its certificate
//! has to come from the one authority that the settings name, for the name they give.

use std::net::Ipv4Addr;
use std::sync::Arc;
use std::time::Duration;

use futures_util::FutureExt;
use serde::Deserialize;
use sqlx::PgConnection;
use sqlx::postgres::{PgConnectOptions, PgSslMode};
use tokio::io::{
    AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader,
    BufWriter, copy, split,
};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio::time::timeout;
use tokio_rustls::TlsConnector;
use tokio_rustls::rustls::pki_types::{CertificateDer, ServerName, pem::PemObject};
use tokio_rustls::rustls::{ClientConfig, RootCertStore, crypto::aws_lc_rs};

const CONNECT_TIME: Duration = Duration::from_secs(10);
/// Postgres says this, and then that the commit went well, if the wait for the second machine
/// was cut short, in whatever way. Nobody has the right to do that (database/node.sh).
const ALONE: &[u8] = b"has already committed locally";
/// Of a notice, one letter and a length before its text. Postgres' own are far shorter.
const NOTICE: u8 = b'N';
const LONGEST_NOTICE: usize = 64 * 1024;

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DatabaseSettings {
    /// `host:port`
    pub address: String,
    /// The certificate of our own authority, in PEM.
    pub authority: String,
    #[serde(flatten)]
    pub identity: DatabaseIdentity,
}

/// Which database it is, and since which change of its machine or restore.
#[derive(Clone, Debug, Deserialize)]
pub struct DatabaseIdentity {
    /// Postgres' system identifier. As text: it has more digits than JSON numbers keep.
    pub system: String,
    /// It goes up with every promotion and every restore. So a machine that led before, and
    /// comes back, is another one.
    pub timeline: i32,
}

#[derive(Debug, thiserror::Error)]
pub enum DatabaseError {
    #[error("the authority of the database's certificate is none")]
    Authority,
    #[error("the address of the database is none")]
    Address,
    #[error("no way to the database could be opened")]
    Local(#[from] std::io::Error),
    #[error("{0} is set: what begins with PG could lead to another database")]
    Variable(String),
}

/// Opens the way, and says how to go it. Nothing but the password comes from outside the
/// settings: sqlx takes addresses and options from variables too, so there may be none.
pub async fn connect_to(
    settings: &DatabaseSettings,
    password: &str,
) -> Result<PgConnectOptions, DatabaseError> {
    if let Some((name, _)) = std::env::vars_os()
        .map(|(name, value)| (name.to_string_lossy().into_owned(), value))
        .find(|(name, _)| name.starts_with("PG"))
    {
        return Err(DatabaseError::Variable(name));
    }
    let authority = CertificateDer::from_pem_slice(settings.authority.as_bytes())
        .map_err(|_| DatabaseError::Authority)?;
    let mut roots = RootCertStore::empty();
    roots.add(authority).map_err(|_| DatabaseError::Authority)?;
    let mut tls = ClientConfig::builder_with_provider(Arc::new(aws_lc_rs::default_provider()))
        .with_safe_default_protocol_versions()
        .map_err(|_| DatabaseError::Authority)?
        .with_root_certificates(roots)
        .with_no_client_auth();
    // Postgres takes TLS from the first byte only from who asks for it by this name.
    tls.alpn_protocols = vec![b"postgresql".to_vec()];
    let tls = TlsConnector::from(Arc::new(tls));
    let address = settings.address.clone();
    let (host, _) = address.rsplit_once(':').ok_or(DatabaseError::Address)?;
    let name = ServerName::try_from(host.to_owned()).map_err(|_| DatabaseError::Address)?;

    let local = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let port = local.local_addr()?.port();
    tokio::spawn(async move {
        let alone = watch::Sender::new(());
        while let Ok((near, _)) = local.accept().await {
            let (tls, name, address) = (tls.clone(), name.clone(), address.clone());
            let alone = alone.clone();
            tokio::spawn(async move {
                let others = alone.subscribe();
                let far = timeout(CONNECT_TIME, async {
                    tls.connect(name, TcpStream::connect(address).await?).await
                });
                match far.await {
                    Ok(Ok(far)) => carry(near, far, &alone, others).await,
                    Ok(Err(error)) => tracing::error!(%error, "the database is not reached"),
                    Err(_) => tracing::error!("the database does not answer"),
                }
            });
        }
    });
    Ok(PgConnectOptions::new_without_pgpass()
        .host("127.0.0.1")
        .port(port)
        .ssl_mode(PgSslMode::Disable)
        .username("chat")
        .password(password)
        .database("chat"))
}

/// Ends with either side, and before a commit is answered that is on one machine alone. All
/// others end with it: what was committed can be seen from then on, and a connection made
/// before would tell whoever asks again that it is saved. A new one waits until it is.
async fn carry(
    near: TcpStream,
    far: impl AsyncRead + AsyncWrite,
    alone: &watch::Sender<()>,
    mut others: watch::Receiver<()>,
) {
    let (mut from_us, mut to_us) = near.into_split();
    let (from_it, mut to_it) = split(far);
    tokio::select! {
        biased;
        _ = others.changed() => {}
        answered = answers(BufReader::with_capacity(32 * 1024, from_it), &mut to_us) => {
            if matches!(answered, Ok(Answered::Alone)) {
                tracing::error!("a save was cut off while it waited for a second machine");
                alone.send_replace(());
            }
        }
        _ = copy(&mut from_us, &mut to_it) => {}
    }
}

#[derive(Debug, PartialEq)]
enum Answered {
    All,
    Alone,
}

/// Passes on message after message, as only a notice of Postgres counts, and not the same
/// words in what somebody has saved.
async fn answers(
    mut from: impl AsyncBufRead + Unpin,
    to: &mut (impl AsyncWrite + Unpin),
) -> std::io::Result<Answered> {
    let mut to = BufWriter::with_capacity(32 * 1024, to);
    loop {
        if from.fill_buf().now_or_never().is_none() {
            to.flush().await?;
        }
        if from.fill_buf().await?.is_empty() {
            to.flush().await?;
            return Ok(Answered::All);
        }
        let kind = from.read_u8().await?;
        let length = from.read_u32().await?;
        let rest = length
            .checked_sub(4)
            .ok_or(std::io::ErrorKind::InvalidData)?;
        if kind == NOTICE {
            if rest as usize > LONGEST_NOTICE {
                return Err(std::io::ErrorKind::InvalidData.into());
            }
            let mut notice = vec![0; rest as usize];
            from.read_exact(&mut notice).await?;
            if notice.windows(ALONE.len()).any(|words| words == ALONE) {
                return Ok(Answered::Alone);
            }
            to.write_u8(kind).await?;
            to.write_u32(length).await?;
            to.write_all(&notice).await?;
        } else {
            to.write_u8(kind).await?;
            to.write_u32(length).await?;
            copy(&mut (&mut from).take(rest.into()), &mut to).await?;
        }
    }
}

/// On every new connection: it is the database that the settings name, and it answers a
/// commit only once a second machine has it. The commit made here waits for all that is in
/// the database by now. After a start it may hold what was never answered, and whoever asks
/// again would be told that it is saved.
pub async fn prove(
    connection: &mut PgConnection,
    identity: &DatabaseIdentity,
) -> Result<(), sqlx::Error> {
    let refuse = |why: &'static str| {
        tracing::error!("{why}");
        Err(sqlx::Error::Configuration(why.into()))
    };
    if sqlx::query_scalar("select pg_is_in_recovery()")
        .fetch_one(&mut *connection)
        .await?
    {
        return refuse("the database is a standby");
    }
    let (system, timeline, waits): (String, String, bool) = sqlx::query_as(
        "select (select system_identifier::text from pg_control_system()),
            substr(pg_walfile_name(pg_current_wal_insert_lsn()), 1, 8),
            current_setting('synchronous_standby_names') <> ''
                and current_setting('synchronous_commit') = 'on'",
    )
    .fetch_one(&mut *connection)
    .await?;
    if system != identity.system || i32::from_str_radix(&timeline, 16) != Ok(identity.timeline) {
        return refuse("this is another database than the settings name");
    }
    if !waits {
        return refuse("the database answers before a second machine has what it saved");
    }
    sqlx::query("select pg_logical_emit_message(true, 'chat', '')")
        .execute(connection)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use rcgen::{BasicConstraints, CertificateParams, CertifiedIssuer, IsCa, KeyPair};
    use sqlx::{ConnectOptions, Connection, PgPool};
    use tokio::io::{copy_bidirectional, duplex};
    use tokio_rustls::{TlsAcceptor, rustls, rustls::pki_types::PrivatePkcs8KeyDer};

    use super::*;

    type Authority = CertifiedIssuer<'static, KeyPair>;

    fn authority() -> Authority {
        let mut params = CertificateParams::new(Vec::new()).unwrap();
        params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        CertifiedIssuer::self_signed(params, KeyPair::generate().unwrap()).unwrap()
    }

    /// Something that passes connections on to the tests' Postgres, behind TLS from the first
    /// byte. Gives its port, and how many got through the TLS.
    async fn machine(by: &Authority, name: &str, pool: &PgPool) -> (u16, Arc<AtomicUsize>) {
        let key = KeyPair::generate().unwrap();
        let params = CertificateParams::new(vec![name.into()]).unwrap();
        let certificate = params.signed_by(&key, by).unwrap();
        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let mut tls = rustls::ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(
                vec![certificate.der().clone()],
                PrivatePkcs8KeyDer::from(key.serialize_der()).into(),
            )
            .unwrap();
        tls.alpn_protocols = vec![b"postgresql".to_vec()];
        let tls = TlsAcceptor::from(Arc::new(tls));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let options = pool.connect_options();
        let real = (options.get_host().to_owned(), options.get_port());
        let through = Arc::new(AtomicUsize::new(0));
        let count = through.clone();
        tokio::spawn(async move {
            loop {
                let (near, _) = listener.accept().await.unwrap();
                let (tls, real, count) = (tls.clone(), real.clone(), count.clone());
                tokio::spawn(async move {
                    if let Ok(mut near) = tls.accept(near).await {
                        count.fetch_add(1, Ordering::SeqCst);
                        let mut far = TcpStream::connect(real).await.unwrap();
                        let _ = copy_bidirectional(&mut near, &mut far).await;
                    }
                });
            }
        });
        (port, through)
    }

    async fn way(trusted: &Authority, port: u16) -> PgConnectOptions {
        let settings = DatabaseSettings {
            address: format!("localhost:{port}"),
            authority: trusted.pem(),
            identity: DatabaseIdentity {
                system: "1".into(),
                timeline: 1,
            },
        };
        connect_to(&settings, "test").await.unwrap()
    }

    #[sqlx::test(migrations = false)]
    async fn only_our_certificate_for_this_name_gets_a_connection(pool: PgPool) {
        let (ours, other) = (authority(), authority());
        for (by, name, good) in [
            (&ours, "localhost", true),
            (&other, "localhost", false),
            (&ours, "elsewhere.example", false),
        ] {
            let (port, through) = machine(by, name, &pool).await;
            let options = way(&ours, port).await;
            // The tests' Postgres knows other names.
            let (known, database) = (pool.connect_options(), pool.connect_options());
            let options = options
                .username(known.get_username())
                .database(database.get_database().unwrap());
            let connected = options.connect().await;
            assert_eq!(connected.is_ok(), good, "{name}");
            assert_eq!(through.load(Ordering::SeqCst), usize::from(good), "{name}");
            if let Ok(mut connection) = connected {
                connection.ping().await.unwrap();
            }
        }
    }

    #[sqlx::test(migrations = false)]
    async fn another_database_and_one_that_answers_alone_are_refused(pool: PgPool) {
        let mut connection = pool.acquire().await.unwrap();
        let system: String =
            sqlx::query_scalar("select system_identifier::text from pg_control_system()")
                .fetch_one(&mut *connection)
                .await
                .unwrap();
        for (system, timeline, why) in [
            ("1", 1, "another database"),
            (&*system, 2, "another database"),
            (&*system, 1, "before a second machine"),
        ] {
            let system = system.to_owned();
            let refused = prove(&mut connection, &DatabaseIdentity { system, timeline }).await;
            assert!(refused.unwrap_err().to_string().contains(why));
        }
    }

    fn message(kind: u8, text: &[u8]) -> Vec<u8> {
        let length = u32::try_from(text.len() + 4).unwrap();
        [&[kind][..], &length.to_be_bytes(), text].concat()
    }

    #[tokio::test]
    async fn an_answer_after_a_wait_that_was_cut_off_never_arrives() {
        let notice = message(NOTICE, &[b"SWARNING\0D", ALONE, b"\0\0"].concat());
        let before = [message(b'D', ALONE), message(NOTICE, b"SWARNING\0")].concat();
        let after = message(b'C', b"COMMIT\0");
        let sent = [&before[..], &notice, &after].concat();
        // Wherever it is cut into parts.
        for cut in 1..sent.len() {
            let (mut postgres, from) = duplex(1024);
            let sent = sent.clone();
            tokio::spawn(async move {
                postgres.write_all(&sent[..cut]).await.unwrap();
                tokio::task::yield_now().await;
                // It may be gone by now.
                let _ = postgres.write_all(&sent[cut..]).await;
            });
            let mut arrived = Vec::new();
            let answered = answers(BufReader::new(from), &mut arrived).await.unwrap();
            assert_eq!(answered, Answered::Alone);
            assert!(before.starts_with(&arrived));
        }
        // Anything else passes as it is.
        let sent = [before, message(b'D', &[b'x'; 99_999]), after].concat();
        let mut arrived = Vec::new();
        let answered = answers(&sent[..], &mut arrived).await.unwrap();
        assert_eq!((answered, &arrived), (Answered::All, &sent));
    }

    /// The words in what somebody saved do nothing. In a notice they end every connection.
    #[sqlx::test(migrations = false)]
    async fn a_wait_that_was_cut_off_ends_the_other_connections_too(pool: PgPool) {
        let ours = authority();
        let (port, _) = machine(&ours, "localhost", &pool).await;
        let known = pool.connect_options();
        let options = way(&ours, port)
            .await
            .username(known.get_username())
            .database(known.get_database().unwrap());
        let mut writer = options.connect().await.unwrap();
        let mut warm = options.connect().await.unwrap();
        let words = std::str::from_utf8(ALONE).unwrap();
        for connection in [&mut writer, &mut warm] {
            let read: String = sqlx::query_scalar("select $1::text")
                .bind(words)
                .fetch_one(connection)
                .await
                .unwrap();
            assert_eq!(read, words);
        }
        let notice = format!("do $$ begin raise warning '{words}'; end $$");
        let cut = sqlx::raw_sql(sqlx::AssertSqlSafe(notice))
            .execute(&mut writer)
            .await;
        assert!(cut.is_err());
        assert!(warm.ping().await.is_err());
        options.connect().await.unwrap().ping().await.unwrap();
    }
}
