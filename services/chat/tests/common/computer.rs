//! A stand-in for the user's computer (`services/computer`), with the same requests
//! and a proof of the same form. Instead of bash it knows a few words, and its
//! files are kept in a map.

use std::collections::BTreeMap;
use std::convert::Infallible;
use std::io;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aci_client::aci::identity::{
    attestation_statement, report_data, report_data_slot, workload_keyset_digest,
};
use axum::body::{Body, Bytes};
use axum::extract::{Query, Request, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router, extract::DefaultBodyLimit};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::net::{TcpListener, TcpStream};
use tokio::runtime::Runtime;
use tokio_rustls::{TlsAcceptor, server::TlsStream};

use super::{guest, machine, now};

/// How its proof is not that of a good computer.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum Fault {
    #[default]
    None,
    OtherRelease,
    EditedLog,
    NoOwner,
    OtherOwner,
    TwoOwners,
    OtherEntry,
    OldNonce,
    OtherKey,
    Expired,
}

#[derive(Default)]
pub struct Inside {
    pub files: BTreeMap<String, Vec<u8>>,
    /// Every request, and each command.
    pub heard: Vec<String>,
    /// Whether any request brought a secret.
    pub knows_secret: bool,
    /// Commands whose reader left.
    pub killed: usize,
    /// A save stops for good after so many bytes.
    pub save_hangs_after: Option<usize>,
    owner: Option<[u8; 32]>,
}

#[derive(Clone)]
pub struct Computer {
    pub address: SocketAddr,
    pub inside: Arc<Mutex<Inside>>,
    fault: Fault,
    spki: String,
    /// Its own, so that every connection ends with it.
    runtime: Arc<Mutex<Option<Runtime>>>,
}

struct Port(TcpListener, TlsAcceptor);

impl axum::serve::Listener for Port {
    type Io = TlsStream<TcpStream>;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        loop {
            let (stream, address) = self.0.accept().await.unwrap();
            if let Ok(stream) = self.1.accept(stream).await {
                return (stream, address);
            }
        }
    }

    fn local_addr(&self) -> io::Result<SocketAddr> {
        self.0.local_addr()
    }
}

type Lines = futures_util::stream::BoxStream<'static, Result<Bytes, io::Error>>;

impl Computer {
    pub async fn blank(fault: Fault) -> Self {
        let (tls, spki) = super::tls_key();
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap();
        let listener = runtime.spawn(TcpListener::bind("127.0.0.1:0"));
        let listener = listener.await.unwrap().unwrap();
        let computer = Self {
            address: listener.local_addr().unwrap(),
            inside: Arc::default(),
            fault,
            spki,
            runtime: Arc::default(),
        };
        let owned = Router::new()
            .route("/v1/commands", post(command))
            .route("/v1/files", get(read).put(write).post(add))
            .route("/v1/workspace", get(save).put(load))
            .route("/v1/claim", get(StatusCode::NO_CONTENT).delete(end))
            .route_layer(middleware::from_fn_with_state(computer.clone(), only_owner));
        let router = Router::new()
            .route("/v1/claim", post(claim))
            .merge(owned)
            .layer(DefaultBodyLimit::disable())
            .layer(middleware::from_fn_with_state(computer.clone(), hear))
            .with_state(computer.clone());
        runtime.spawn(async move { axum::serve(Port(listener, tls), router).await });
        *computer.runtime.lock().unwrap() = Some(runtime);
        computer
    }

    pub fn measurements() -> Vec<u8> {
        let mut measured = machine("computer").measurements(None);
        measured["schema"] = "computer-measurements/v1".into();
        measured.to_string().into()
    }

    /// Nobody reaches it any more, and its files are gone.
    pub fn destroy(&self) {
        self.inside.lock().unwrap().files.clear();
        if let Some(runtime) = self.runtime.lock().unwrap().take() {
            runtime.shutdown_background();
        }
    }

    pub fn is_destroyed(&self) -> bool {
        self.runtime.lock().unwrap().is_none()
    }

    pub fn heard(&self, what: &str) -> usize {
        let inside = self.inside.lock().unwrap();
        inside.heard.iter().filter(|heard| *heard == what).count()
    }

    pub fn file(&self, name: &str) -> Option<Vec<u8>> {
        self.inside.lock().unwrap().files.get(name).cloned()
    }

    fn proof(&self, owner: &[u8], nonce: &str) -> Value {
        let program = match self.fault {
            Fault::OtherRelease => "other",
            _ => "computer",
        };
        let mut machine = machine(program);
        let mut names = vec![owner.to_vec()];
        match self.fault {
            Fault::NoOwner => names.clear(),
            Fault::OtherOwner => names = vec![vec![9; 32]],
            Fault::TwoOwners => names.push(vec![9; 32]),
            Fault::OtherEntry => machine.extend("other", owner),
            _ => {}
        }
        for name in names {
            machine.extend("sandbox-owner", &name);
        }
        let old = "00".repeat(32);
        let nonce = if self.fault == Fault::OldNonce {
            &old
        } else {
            nonce
        };
        let spki = match self.fault {
            Fault::OtherKey => "ab".repeat(32),
            _ => self.spki.clone(),
        };
        let keyset = json!({
            "subject": null,
            "not_after": if self.fault == Fault::Expired { 1 } else { now() + 1000 },
            "receipt_signing_keys": [],
            "e2ee_public_keys": [],
            "tls_public_keys": [{ "spki_sha256": spki }],
        });
        let digest = workload_keyset_digest(&keyset).unwrap();
        let statement = attestation_statement(&digest, Some(nonce)).unwrap();
        let data = report_data_slot(report_data(&statement));
        let mut quoted = machine.clone();
        if self.fault == Fault::EditedLog {
            quoted.extend("other", owner);
        }
        let attestation = guest::attestation(&machine, quoted.quote(data), data);
        json!({
            "keyset": keyset,
            "attestation": hex::encode(attestation),
            "app_compose": program,
        })
    }
}

async fn hear(State(computer): State<Computer>, request: Request, next: Next) -> Response {
    {
        let mut inside = computer.inside.lock().unwrap();
        let heard = format!("{} {}", request.method(), request.uri().path());
        inside.heard.push(heard);
        inside.knows_secret |= request.headers().contains_key(header::AUTHORIZATION);
    }
    next.run(request).await
}

async fn claim(State(computer): State<Computer>, Json(claim): Json<Value>) -> Response {
    let mut owner = [0; 32];
    hex::decode_to_slice(claim["owner"].as_str().unwrap(), &mut owner).unwrap();
    let first = *computer.inside.lock().unwrap().owner.get_or_insert(owner);
    if first != owner {
        return (StatusCode::CONFLICT, "claimed").into_response();
    }
    Json(computer.proof(&owner, claim["nonce"].as_str().unwrap())).into_response()
}

async fn only_owner(
    State(computer): State<Computer>,
    headers: HeaderMap,
    request: Request,
    next: Next,
) -> Response {
    let secret = headers.get(header::AUTHORIZATION);
    let secret = secret.and_then(|value| value.as_bytes().strip_prefix(b"Bearer "));
    let shown: Option<[u8; 32]> = secret.map(|secret| Sha256::digest(secret).into());
    if shown.is_none() || shown != computer.inside.lock().unwrap().owner {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    next.run(request).await
}

/// Counts a command whose reader leaves before it is over.
struct Watch(Arc<Mutex<Inside>>, bool);

impl Drop for Watch {
    fn drop(&mut self) {
        if !self.1 {
            self.0.lock().unwrap().killed += 1;
        }
    }
}

/// `say <text>`, `put <file> <text>`, `fill <file> <bytes>`, `cat <file>`, `flood`,
/// `burn` (needs too much memory), `cut` (the connection breaks after some output) and
/// `hang`. Others fail.
async fn command(State(computer): State<Computer>, Json(asked): Json<Value>) -> Response {
    let command = asked["command"].as_str().unwrap().to_owned();
    computer.inside.lock().unwrap().heard.push(command.clone());
    let line = |value: Value| Ok::<_, io::Error>(Bytes::from(format!("{value}\n")));
    let output = move |text: &str| line(json!({ "output": text }));
    let exit = move |code: i32| line(json!({ "exit": code }));
    let lines: Lines = Box::pin(async_stream::stream! {
        let mut watch = Watch(computer.inside.clone(), false);
        let mut words = command.splitn(3, ' ');
        let (word, first) = (words.next().unwrap(), words.next().unwrap_or_default());
        let rest = words.next().unwrap_or_default().to_owned();
        let mut code = 0;
        match word {
            "ls" => {
                let count = computer.inside.lock().unwrap().files.len();
                yield output(&format!("{count}\n"));
            }
            "say" => yield output(&command[4..]),
            "put" => {
                computer.inside.lock().unwrap().files.insert(first.into(), rest.into());
            }
            "fill" => {
                let content = vec![b'x'; rest.parse().unwrap()];
                computer.inside.lock().unwrap().files.insert(first.into(), content);
            }
            "cat" => match computer.file(first) {
                Some(content) => yield output(&String::from_utf8_lossy(&content)),
                None => {
                    yield output("no such file\n");
                    code = 1;
                }
            },
            "flood" => for at in 0..200 {
                yield output(&format!("{at:06}\u{1}é{}", "x".repeat(500)));
            },
            "burn" => {
                watch.1 = true;
                yield line(json!({ "killed": "memory" }));
                return;
            }
            "cut" => {
                yield output("begun");
                tokio::time::sleep(Duration::from_millis(50)).await;
                watch.1 = true;
                yield Err(io::Error::other("cut"));
                return;
            }
            "hang" => {
                yield output("begun");
                loop {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    yield Ok("\n".into());
                }
            }
            _ => {
                yield output("not found\n");
                code = 127;
            }
        }
        watch.1 = true;
        yield exit(code);
    });
    Body::from_stream(lines).into_response()
}

type Path = Query<BTreeMap<String, String>>;

fn refused(message: &str) -> Response {
    let error = json!({ "error": { "kind": "refused", "message": message } });
    (StatusCode::UNPROCESSABLE_ENTITY, Json(error)).into_response()
}

async fn read(State(computer): State<Computer>, Query(query): Path) -> Response {
    match computer.file(&query["path"]) {
        Some(content) if content.len() > 10 << 20 => StatusCode::PAYLOAD_TOO_LARGE.into_response(),
        Some(content) => content.into_response(),
        None => refused(&format!("{}: no such file", query["path"])),
    }
}

async fn write(State(computer): State<Computer>, Query(query): Path, content: Bytes) -> StatusCode {
    let mut inside = computer.inside.lock().unwrap();
    inside.files.insert(query["path"].clone(), content.into());
    StatusCode::NO_CONTENT
}

async fn add(State(computer): State<Computer>, Query(query): Path, content: Bytes) -> Json<Value> {
    let files = &mut computer.inside.lock().unwrap().files;
    let mut path = query["path"].clone();
    while files.get(&path).is_some_and(|there| *there != content) {
        path += " (2)";
    }
    files.insert(path.clone(), content.into());
    Json(json!({ "path": path }))
}

/// The archive is the names and lengths, and then the contents.
async fn save(State(computer): State<Computer>) -> Response {
    let (archive, hangs) = {
        let inside = computer.inside.lock().unwrap();
        let names: Vec<_> = inside
            .files
            .iter()
            .map(|(name, content)| (name, content.len()))
            .collect();
        let mut archive = format!("{}\n", json!(names)).into_bytes();
        inside
            .files
            .values()
            .for_each(|content| archive.extend(content));
        (archive, inside.save_hangs_after)
    };
    let pieces = async_stream::stream! {
        let whole = Bytes::from(archive);
        let end = hangs.unwrap_or(whole.len()).min(whole.len());
        for at in (0..end).step_by(1 << 16) {
            yield Ok::<_, Infallible>(whole.slice(at..end.min(at + (1 << 16))));
        }
        if hangs.is_some() {
            std::future::pending::<()>().await;
        }
    };
    Body::from_stream(pieces).into_response()
}

/// It ends if the archive breaks off.
async fn load(State(computer): State<Computer>, archive: Request) -> Response {
    if !computer.inside.lock().unwrap().files.is_empty() {
        return (StatusCode::CONFLICT, "notEmpty").into_response();
    }
    let Ok(archive) = axum::body::to_bytes(archive.into_body(), usize::MAX).await else {
        computer.destroy();
        return StatusCode::UNPROCESSABLE_ENTITY.into_response();
    };
    let line = archive.iter().position(|byte| *byte == b'\n').unwrap();
    let names: Vec<(String, usize)> = serde_json::from_slice(&archive[..line]).unwrap();
    let mut at = line + 1;
    for (name, length) in names {
        let content = archive[at..at + length].to_vec();
        computer.inside.lock().unwrap().files.insert(name, content);
        at += length;
    }
    StatusCode::NO_CONTENT.into_response()
}

async fn end(State(computer): State<Computer>) -> StatusCode {
    // The answer is on its way first.
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(50)).await;
        computer.destroy();
    });
    StatusCode::NO_CONTENT
}
