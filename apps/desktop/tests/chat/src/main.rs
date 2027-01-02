//! The chat service as it is, two instances of it, between stand-ins that sign
//! what the real ones would. Writes the settings of a client for it to the file
//! given, and serves until it is stopped.
//!
//! `DATABASE_URL=postgres://… chat-stand-in <settings.json> <web origin>`

mod gateway;
mod guest;
mod impostor;
mod operator;
mod push_service;
mod sign_in;
mod web_search;

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use chat_service::{
    Config, GatewayRelease, IssuerKind, PushConfig, PushServices, QuoteCheck, ReleaseSource,
    SearchConfig, SourceProvenance, Timing,
};
use serde_json::json;
use sqlx::{PgPool, postgres::PgConnectOptions};
use test_hardware::{Machine, Vendor};
use tokio::net::{TcpListener, UnixListener};
use tokio::signal::unix::{SignalKind, signal};

/// Where `playwright.config.mjs` serves the page that shows shared chats.
const SHARE_PAGE: &str = "http://localhost:8124";

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_target(false)
        .with_writer(std::io::stderr)
        .init();
    let mut arguments = std::env::args().skip(1);
    let (Some(settings), Some(web)) = (arguments.next(), arguments.next()) else {
        panic!("usage: chat-stand-in <settings.json> <web origin>");
    };
    let database = std::env::var("DATABASE_URL").expect("DATABASE_URL");
    let database: PgConnectOptions = database.parse().unwrap();

    let vendor = Vendor::new();
    let pccs = vendor
        .serve(TcpListener::bind("127.0.0.1:0").await.unwrap())
        .await
        .unwrap();
    let (gateway, gateway_release) = gateway::serve(&vendor).await;
    let issuers = sign_in::serve().await;
    let provider = web_search::serve().await;
    let push = push_service::serve().await;
    let operator = operator::serve(PgPool::connect_lazy_with(database.clone())).await;

    let machine = Machine::running(&vendor, "chat");
    let service_release = machine.measurements(None);
    let elsewhere = Machine::running(&Vendor::new(), "chat");
    let impostors = json!({
        "hardware": impostor::serve(elsewhere, true).await,
        "key": impostor::serve(machine.clone(), false).await,
    });
    let socket = std::env::temp_dir().join(format!("guest-{}.sock", std::process::id()));
    guest::serve(machine, UnixListener::bind(&socket).unwrap());

    let listeners = [
        TcpListener::bind("127.0.0.1:0").await.unwrap(),
        TcpListener::bind("127.0.0.1:0").await.unwrap(),
    ];
    let instances: Vec<_> = listeners
        .iter()
        .map(|listener| format!("http://{}", listener.local_addr().unwrap()))
        .collect();
    let identity = |path: &str| format!("http://{issuers}{path}").parse().unwrap();
    for (listener, instance) in listeners.into_iter().zip(&instances) {
        let config = Config {
            identity: None,
            guests: None,
            instance: instance.clone(),
            instances: instances.clone(),
            guest: socket.to_str().unwrap().into(),
            source: SourceProvenance {
                repo_url: Some("https://example.com/chat".into()),
                repo_commit: Some("00".into()),
                ..SourceProvenance::default()
            },
            releases: ReleaseSource::Fixed(vec![
                GatewayRelease::parse(gateway_release.to_string().as_bytes()).unwrap(),
            ]),
            // Only the service's own check of the gateway. The client checks all.
            quotes: QuoteCheck::Unsigned,
            gateway: format!("https://{gateway}/v1").parse().unwrap(),
            issuers: vec![
                (IssuerKind::Redpill, identity("/redpill/account")),
                (IssuerKind::Phala, identity("/phala/self")),
            ],
            transcription_model: Some("speech".into()),
            search: Some(SearchConfig {
                address: format!("http://{provider}").parse().unwrap(),
                key: "test".to_owned().into(),
                per_day: 50,
                links: true,
                research_steps: 18,
            }),
            computer: None,
            limited_runs: true,
            documents: true,
            document_writes: true,
            folder: vec![],
            push: Some(PushConfig {
                key: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc"
                    .to_owned()
                    .into(),
                contact: "mailto:test@example.com".into(),
                services: PushServices::StandIn(format!("http://{push}")),
            }),
            origins: vec![web.parse().unwrap()],
            share_page: Some(SHARE_PAGE.parse().unwrap()),
            timing: Timing::default(),
        };
        let router = chat_service::start(config, database.clone()).await.unwrap();
        tokio::spawn(chat_service::serve(listener, router));
    }

    let at = |path: &str| format!("http://{issuers}{path}");
    let written = json!({
        "service": {
            "addresses": instances,
            "releases": { "service": [service_release], "gateway": [gateway_release] },
            "signIn": {
                "phala": { "client": "test", "scope": sign_in::PHALA_SCOPE, "authorize": at("/phala/authorize"), "token": at("/phala/token"), "account": at("/phala/self"), "revoke": at("/phala/revoke"), "resource": at("/phala") },
                "redpill": { "client": "test", "scope": "chat", "authorize": at("/redpill/authorize"), "token": at("/redpill/token"), "account": at("/redpill/account"), "key": at("/redpill/key"), "balance": at("/redpill/balance") },
            },
        },
        "hardware": { "root": BASE64.encode(vendor.root()), "pccs": pccs },
        "impostors": impostors,
        "operator": format!("http://{operator}/draining"),
        "push": format!("http://{push}/push"),
    });
    std::fs::write(settings, written.to_string()).unwrap();
    println!("ready");
    // The service in it listens for this too, so it would not end by itself.
    let mut ended = signal(SignalKind::terminate()).unwrap();
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = ended.recv() => {}
    }
}
