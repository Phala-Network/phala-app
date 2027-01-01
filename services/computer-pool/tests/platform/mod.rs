//! Phala Cloud as this program sees it. The answers are those of the real one, taken
//! from its API and its source on 2026-12-31 and 2027-01-01.

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use axum::extract::{Path, Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::middleware::{Next, from_fn};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use reqwest::Client;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_rustls::TlsAcceptor;
use tokio_rustls::rustls::ServerConfig;
use tokio_rustls::rustls::crypto::aws_lc_rs;

pub const APP: &str = "0123456789abcdef0123456789abcdef01234567";
pub const KEY: &str = "phak_test";
pub const RELEASE: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
pub const TEMPLATE: &str = "11111111-1111-4111-8111-111111111111";
const DOMAIN: &str = "gateway.example";

/// What it says when it makes none.
pub const REFUSALS: [(u16, &str); 6] = [
    (
        400,
        r#"{"detail":"Node 27 insufficient vCPU: required=2 available=1"}"#,
    ),
    (401, r#"{"detail":"Invalid API key"}"#),
    (402, r#"{"detail":"Insufficient balance"}"#),
    (
        403,
        r#"{"detail":{"error_code":"ERR-06-016","message":"This API key does not have the scope this request needs"}}"#,
    ),
    (
        409,
        r#"{"error_code":"ERR-01-004","message":"A CVM with name 'computer-1' already exists in this workspace"}"#,
    ),
    (429, r#"{"detail":"Rate limit exceeded"}"#),
];

#[derive(Default)]
pub struct Inside {
    machines: Vec<Value>,
    pub releases: Vec<String>,
    /// Whether a new machine gets as far as answering.
    pub starts: bool,
    /// It makes them, but they end at once.
    pub breaks: bool,
    pub refusal: Option<(u16, &'static str)>,
    pub loses_answers: bool,
    pub broken: bool,
    /// It refuses to delete.
    pub keeps: bool,
    /// It begins to delete, and then nobody goes on with it until it is asked again.
    pub gives_up: bool,
    /// Its host makes none. It keeps what it noted before it asked the host.
    pub host_fails: bool,
    /// It deletes, but that takes long. Meanwhile they answer.
    pub is_slow: bool,
    pub lists_any_app: bool,
    up: Vec<String>,
    made: usize,
    asked: usize,
    /// A machine that is there, but not in the list.
    pub list_lacks: Option<String>,
    /// What it says when it is asked for one machine.
    pub find_refusal: Option<(u16, &'static str)>,
    /// The UUIDs that it was asked to delete, each time.
    pub deleted: Vec<String>,
}

impl Inside {
    pub fn add(&mut self, name: &str) {
        self.made += 1;
        let number = self.made;
        let uuid = format!("22222222-2222-4222-8222-{number:012}");
        let instance = format!("{number:040x}");
        let release = self.releases.last().unwrap();
        self.machines.push(json!({
            "id": format!("cvm_{number}"),
            "name": name,
            "app_id": APP,
            "vm_uuid": uuid,
            "instance_id": instance,
            "resource": { "instance_type": "tdx.medium", "vcpu": 2, "memory_in_gb": 4, "disk_in_gb": 20 },
            "status": match () {
                () if self.breaks => "error",
                () if self.starts => "running",
                () => "starting",
            },
            "in_progress": false,
            "progress": null,
            "compose_hash": release,
            "gateway": { "base_domain": DOMAIN, "cname": format!("gateway.{DOMAIN}") },
            "hourly_rate": { "total": null, "compute": null, "disk": null },
            "billing_interval": "unmetered",
            "created_at": "2026-12-31T08:16:41.339569Z",
        }));
        if self.starts && !self.breaks {
            self.up.push(instance);
        }
    }

    /// It noted the machine, but the host has not made it, or never will.
    pub fn add_without_uuid(&mut self, name: &str, status: &str) {
        self.add(name);
        let machine = self.named(name);
        machine["vm_uuid"] = Value::Null;
        machine["instance_id"] = Value::Null;
        machine["status"] = status.into();
    }

    /// The host made it after all.
    pub fn host_answers(&mut self, name: &str) {
        let machine = self.named(name);
        machine["vm_uuid"] = "33333333-3333-4333-8333-333333333333".into();
        machine["instance_id"] = "3".repeat(40).into();
        self.up(name);
    }

    fn named(&mut self, name: &str) -> &mut Value {
        let mut machines = self.machines.iter_mut();
        machines.find(|machine| machine["name"] == name).unwrap()
    }

    /// It answers, whatever the platform says of it.
    pub fn wake(&mut self, name: &str) {
        let instance = self.named(name)["instance_id"].as_str().unwrap().to_owned();
        self.up.push(instance);
    }

    pub fn up(&mut self, name: &str) {
        self.named(name)["status"] = "running".into();
        self.wake(name);
    }

    /// As a list that is older than the last request says it.
    pub fn forget_deletions(&mut self) {
        for machine in &mut self.machines {
            if machine["status"] == "deleting" {
                machine["status"] = "running".into();
            }
        }
    }

    pub fn rename(&mut self, name: &str, other: &str) {
        self.named(name)["name"] = other.into();
    }

    pub fn vanish(&mut self, name: &str) {
        self.machines.retain(|one| one["name"] != name);
    }

    pub fn silence(&mut self, name: &str) {
        let instance = self.named(name)["instance_id"].clone();
        self.up.retain(|up| instance != up.as_str());
    }

    pub fn off(&mut self, name: &str) {
        self.silence(name);
        self.named(name)["status"] = "stopped".into();
    }

    pub fn off_at(&mut self, address: &str) {
        let mut machines = self.machines.iter();
        let is_there =
            |one: &&Value| address.starts_with(one["instance_id"].as_str().unwrap_or("-"));
        let name = machines
            .find(is_there)
            .map(|one| one["name"].as_str().unwrap().to_owned());
        if let Some(name) = name {
            self.off(&name);
        }
    }
}

type Shared = Arc<Mutex<Inside>>;

pub struct Cloud {
    pub root: String,
    /// Where its gateway listens, whichever machine is meant.
    pub port: u16,
    gateway: SocketAddr,
    inside: Shared,
}

struct Gateway(SocketAddr);

impl Resolve for Gateway {
    fn resolve(&self, _: Name) -> Resolving {
        let addresses: Addrs = Box::new([self.0].into_iter());
        Box::pin(async { Ok(addresses) })
    }
}

impl Cloud {
    pub async fn start() -> Self {
        let mut inside = Inside {
            releases: vec![RELEASE.into()],
            starts: true,
            ..Inside::default()
        };
        inside.add("template");
        inside.off("template");
        inside.machines[0]["vm_uuid"] = TEMPLATE.into();
        let inside = Arc::new(Mutex::new(inside));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let root = format!("http://{}/api/v1", listener.local_addr().unwrap());
        let routes = Router::new()
            .route("/api/v1/apps/{app}/cvms", get(list))
            .route("/api/v1/apps/{app}/instances", post(make))
            .route("/api/v1/cvms/{id}", get(find).delete(remove))
            .layer(from_fn(only_with_key))
            .with_state(inside.clone());
        tokio::spawn(async move { axum::serve(listener, routes).await.unwrap() });
        let gateway = gateway(inside.clone()).await;
        Self {
            root,
            port: gateway.port(),
            gateway,
            inside,
        }
    }

    pub fn visitor(&self) -> Client {
        let visitor = computer_pool::visitor().dns_resolver(Arc::new(Gateway(self.gateway)));
        visitor.build().unwrap()
    }

    pub fn set(&self, change: impl FnOnce(&mut Inside)) {
        change(&mut self.inside.lock().unwrap());
    }

    /// Of all but the template.
    pub fn names(&self) -> Vec<String> {
        let inside = self.inside.lock().unwrap();
        let machines = inside
            .machines
            .iter()
            .filter(|one| one["vm_uuid"] != TEMPLATE);
        let mut names: Vec<_> = machines
            .map(|one| one["name"].as_str().unwrap().to_owned())
            .collect();
        names.sort();
        names
    }

    pub fn has_template(&self) -> bool {
        let inside = self.inside.lock().unwrap();
        inside.machines.iter().any(|one| one["vm_uuid"] == TEMPLATE)
    }

    pub fn address(&self, name: &str) -> String {
        let mut inside = self.inside.lock().unwrap();
        let instance = inside.named(name)["instance_id"].clone();
        format!(
            "{}-8443s.{DOMAIN}:{}",
            instance.as_str().unwrap(),
            self.port
        )
    }

    pub fn uuid(&self, name: &str) -> String {
        let mut inside = self.inside.lock().unwrap();
        inside.named(name)["vm_uuid"].as_str().unwrap().to_owned()
    }

    /// How many there ever were, without the template.
    pub fn made(&self) -> usize {
        self.inside.lock().unwrap().made - 1
    }

    pub fn asked(&self) -> usize {
        self.inside.lock().unwrap().asked
    }

    /// How many different ones it was asked to delete.
    pub fn deletions(&self) -> usize {
        let mut deleted = self.inside.lock().unwrap().deleted.clone();
        deleted.sort();
        deleted.dedup();
        deleted.len()
    }
}

async fn only_with_key(headers: HeaderMap, request: Request, next: Next) -> Response {
    let header = |name: &str| headers.get(name).cloned();
    let known = header("x-api-key").is_some_and(|key| key == KEY);
    let right = header("x-phala-version").is_some_and(|version| version == "2026-06-23");
    if !known {
        let body = json!({ "detail": "Invalid API key" });
        return (StatusCode::UNAUTHORIZED, Json(body)).into_response();
    }
    assert!(right);
    next.run(request).await
}

async fn list(State(inside): State<Shared>, Path(app): Path<String>) -> Response {
    let mut inside = inside.lock().unwrap();
    if inside.broken {
        return StatusCode::BAD_GATEWAY.into_response();
    }
    let listed = inside.machines.iter();
    let any = inside.lists_any_app;
    let lacks = inside.list_lacks.as_deref();
    let listed: Vec<_> = listed
        .filter(|one| any || one["app_id"] == app)
        .filter(|one| lacks.is_none_or(|name| one["name"] != name))
        .cloned()
        .collect();
    // What it deletes is listed for a while, and then gone.
    if !inside.is_slow {
        inside
            .machines
            .retain(|one| one["status"] != "deleting" || one["given_up"] == true);
    }
    Json(listed).into_response()
}

async fn find(State(inside): State<Shared>, Path(uuid): Path<String>) -> Response {
    let inside = inside.lock().unwrap();
    if let Some((status, body)) = inside.find_refusal {
        return (StatusCode::from_u16(status).unwrap(), body).into_response();
    }
    let is_meant = |one: &&Value| one["vm_uuid"] == uuid || one["id"] == uuid;
    let machine = inside.machines.iter().find(is_meant);
    match machine {
        Some(machine) => Json(machine.clone()).into_response(),
        None => no_machine(),
    }
}

fn no_machine() -> Response {
    let body = json!({ "detail": {
        "error_code": "ERR-03-001", "message": "The requested CVM was not found",
    } });
    (StatusCode::NOT_FOUND, Json(body)).into_response()
}

async fn make(
    State(inside): State<Shared>,
    Path(app): Path<String>,
    Json(wish): Json<Value>,
) -> Response {
    let mut inside = inside.lock().unwrap();
    inside.asked += 1;
    if let Some((status, body)) = inside.refusal {
        return (StatusCode::from_u16(status).unwrap(), body).into_response();
    }
    if !inside.machines.iter().any(|one| one["app_id"] == app) {
        let body = json!({ "detail": format!("No surviving instance found for app {app}") });
        return (StatusCode::NOT_FOUND, Json(body)).into_response();
    }
    let name = wish["name"].as_str().unwrap();
    assert!((5..=63).contains(&name.len()));
    if inside.machines.iter().any(|one| one["name"] == name) {
        return (StatusCode::CONFLICT, REFUSALS[4].1).into_response();
    }
    let release = wish["compose_hash"].as_str().unwrap();
    if !inside.releases.iter().any(|known| known == release) {
        let why = format!(
            "compose_hash {release} does not belong to app {app} or its revision is unavailable"
        );
        return (StatusCode::BAD_REQUEST, Json(json!({ "detail": why }))).into_response();
    }
    if inside.host_fails {
        inside.add_without_uuid(name, "error");
        let body = json!({ "detail": "Failed to replicate CVM" });
        return (StatusCode::INTERNAL_SERVER_ERROR, Json(body)).into_response();
    }
    inside.add(name);
    if inside.loses_answers {
        return StatusCode::GATEWAY_TIMEOUT.into_response();
    }
    Json(inside.machines.last().unwrap().clone()).into_response()
}

async fn remove(State(inside): State<Shared>, Path(uuid): Path<String>) -> Response {
    let mut inside = inside.lock().unwrap();
    inside.deleted.push(uuid.clone());
    if inside.keeps {
        let body = json!({ "detail": "This operation is already in progress" });
        return (StatusCode::CONFLICT, Json(body)).into_response();
    }
    let gives_up = inside.gives_up;
    let is_meant = |one: &Value| one["vm_uuid"] == uuid || one["id"] == uuid;
    let Some(at) = inside.machines.iter().position(is_meant) else {
        return no_machine();
    };
    if inside.machines[at]["vm_uuid"].is_null() {
        // No host has to do anything.
        inside.machines.remove(at);
    } else {
        inside.machines[at]["status"] = "deleting".into();
        inside.machines[at]["given_up"] = gives_up.into();
    }
    StatusCode::NO_CONTENT.into_response()
}

/// Passes TLS to the machines that are up, which refuse whoever is not their owner. It
/// ends other connections.
async fn gateway(inside: Shared) -> SocketAddr {
    let made = rcgen::generate_simple_self_signed(["computer".to_owned()]).unwrap();
    let key =
        tokio_rustls::rustls::pki_types::PrivatePkcs8KeyDer::from(made.signing_key.serialize_der());
    let config = ServerConfig::builder_with_provider(Arc::new(aws_lc_rs::default_provider()));
    let config = config.with_safe_default_protocol_versions().unwrap();
    let config = config.with_no_client_auth();
    let config = config
        .with_single_cert(vec![made.cert.into()], key.into())
        .unwrap();
    let tls = TlsAcceptor::from(Arc::new(config));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let (tls, inside) = (tls.clone(), inside.clone());
            tokio::spawn(async move {
                let Ok(mut stream) = tls.accept(stream).await else {
                    return;
                };
                let name = stream
                    .get_ref()
                    .1
                    .server_name()
                    .unwrap_or_default()
                    .to_owned();
                let is_up = |up: &String| name == format!("{up}-8443s.{DOMAIN}");
                if !inside.lock().unwrap().up.iter().any(is_up) {
                    return;
                }
                let _ = stream.read(&mut [0; 4096]).await;
                let answer =
                    b"HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";
                let _ = stream.write_all(answer).await;
                let _ = stream.shutdown().await;
            });
        }
    });
    address
}
