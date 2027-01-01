//! The way to a database on machines of our own: who leads gets the connections, and only
//! a certificate of our own authority is good.

use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

use chat_service::{DatabaseMachine, DatabaseMachines, through};
use rcgen::{BasicConstraints, CertificateParams, CertifiedIssuer, IsCa, KeyPair};
use sqlx::{ConnectOptions, Connection, postgres::PgConnectOptions};
use tokio::io::{AsyncReadExt, AsyncWriteExt, copy_bidirectional};
use tokio_rustls::{TlsAcceptor, rustls, rustls::pki_types::PrivatePkcs8KeyDer};

use crate::*;

type Authority = CertifiedIssuer<'static, KeyPair>;

fn authority() -> Authority {
    let mut params = CertificateParams::new(Vec::new()).unwrap();
    params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    CertifiedIssuer::self_signed(params, KeyPair::generate().unwrap()).unwrap()
}

/// A machine: Postgres behind TLS from the first byte, and Patroni beside it.
struct Machine {
    addresses: DatabaseMachine,
    /// The timeline on which it leads, or 0.
    leads: Arc<AtomicU64>,
    connections: Arc<AtomicUsize>,
}

async fn machine(authority: &Authority, database: &PgConnectOptions, timeline: u64) -> Machine {
    let key = KeyPair::generate().unwrap();
    let params = CertificateParams::new(vec!["localhost".into()]).unwrap();
    let certificate = params.signed_by(&key, authority).unwrap();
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
    let patroni = TlsAcceptor::from(Arc::new(tls.clone()));
    tls.alpn_protocols = vec![b"postgresql".to_vec()];
    let postgres = TlsAcceptor::from(Arc::new(tls));
    let leads = Arc::new(AtomicU64::new(timeline));
    let connections = Arc::new(AtomicUsize::new(0));

    let sql = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rest = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addresses = DatabaseMachine {
        postgres: format!("localhost:{}", sql.local_addr().unwrap().port()),
        patroni: format!("localhost:{}", rest.local_addr().unwrap().port()),
    };
    let real = (database.get_host().to_owned(), database.get_port());
    let count = connections.clone();
    tokio::spawn(async move {
        loop {
            let (near, _) = sql.accept().await.unwrap();
            let (postgres, real, count) = (postgres.clone(), real.clone(), count.clone());
            tokio::spawn(async move {
                let Ok(mut near) = postgres.accept(near).await else {
                    return;
                };
                count.fetch_add(1, Ordering::SeqCst);
                let mut far = tokio::net::TcpStream::connect(real).await.unwrap();
                let _ = copy_bidirectional(&mut near, &mut far).await;
                count.fetch_sub(1, Ordering::SeqCst);
            });
        }
    });
    let state = leads.clone();
    tokio::spawn(async move {
        loop {
            let (near, _) = rest.accept().await.unwrap();
            let (patroni, state) = (patroni.clone(), state.clone());
            tokio::spawn(async move {
                let Ok(mut near) = patroni.accept(near).await else {
                    return;
                };
                let mut asked = [0; 4096];
                while near.read(&mut asked).await.is_ok_and(|read| read > 0) {
                    let timeline = state.load(Ordering::SeqCst);
                    let status = if timeline > 0 { "200 OK" } else { "503 No" };
                    let body = format!("{{\"timeline\": {timeline}}}");
                    let length = body.len();
                    let answer =
                        format!("HTTP/1.1 {status}\r\ncontent-length: {length}\r\n\r\n{body}");
                    near.write_all(answer.as_bytes()).await.unwrap();
                }
            });
        }
    });
    Machine {
        addresses,
        leads,
        connections,
    }
}

fn machines(authority: &Authority, machines: &[&Machine]) -> DatabaseMachines {
    DatabaseMachines {
        machines: machines
            .iter()
            .map(|machine| machine.addresses.clone())
            .collect(),
        authority: authority.pem(),
    }
}

#[sqlx::test(migrations = false)]
async fn connections_go_to_the_machine_that_leads_and_end_with_its_lead(pool: PgPool) {
    let ours = authority();
    let database = (*pool.connect_options()).clone();
    let one = machine(&ours, &database, 1).await;
    let two = machine(&ours, &database, 0).await;
    let way = through(machines(&ours, &[&one, &two]), database.clone());
    let way = way.await.unwrap();
    let mut first = way.connect().await.unwrap();
    first.ping().await.unwrap();
    assert_eq!(one.connections.load(Ordering::SeqCst), 1);
    assert_eq!(two.connections.load(Ordering::SeqCst), 0);

    // The first does not notice for a while, and still says that it leads.
    two.leads.store(2, Ordering::SeqCst);
    while first.ping().await.is_ok() {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let mut next = way.connect().await.unwrap();
    next.ping().await.unwrap();
    assert_eq!(two.connections.load(Ordering::SeqCst), 1);
    assert_eq!(one.connections.load(Ordering::SeqCst), 0);
}

#[sqlx::test(migrations = false)]
async fn a_machine_with_a_certificate_of_somebody_else_gets_nothing(pool: PgPool) {
    let (ours, other) = (authority(), authority());
    let database = (*pool.connect_options()).clone();
    let strange = machine(&other, &database, 1).await;
    let way = through(machines(&ours, &[&strange]), database);
    assert!(way.await.unwrap().connect().await.is_err());
    assert_eq!(strange.connections.load(Ordering::SeqCst), 0);
}

/// The one of these tests answers alone, as one of ours must never do.
#[sqlx::test(migrations = false)]
async fn a_database_that_answers_alone_is_refused(pool: PgPool) {
    let upstream = upstream().await;
    let mut config = config("127.0.0.1:1".parse().unwrap(), &upstream, quick_timing());
    config.two_machines = true;
    let started = chat_service::start(config, (*pool.connect_options()).clone()).await;
    assert!(matches!(
        started,
        Err(chat_service::StartError::Database(_))
    ));
}
