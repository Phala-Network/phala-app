//! dstack's guest agent (`dstack.guest.v1`) of a test machine, as a program on it asks.

use std::sync::{Arc, Mutex};

use axum::{Json, Router, extract::State, http::StatusCode, routing::post};
use serde::{Deserialize, Serialize};
use serde_bytes::ByteBuf;
use serde_json::{Value, json};
use test_hardware::Machine;
use tokio::net::UnixListener;

#[derive(Serialize)]
struct Kind<T> {
    kind: &'static str,
    data: T,
}

/// dstack's versioned attestation, which travels as MessagePack.
#[derive(Serialize)]
struct Attestation {
    version: u64,
    platform: Kind<Tdx>,
    stack: Kind<Dstack>,
}

#[derive(Serialize)]
struct Tdx {
    quote: ByteBuf,
    event_log: Vec<Event>,
}

#[derive(Serialize)]
struct Event {
    imr: u32,
    event_type: u32,
    digest: ByteBuf,
    event: String,
    event_payload: ByteBuf,
}

/// The same in a report.
#[derive(Deserialize)]
struct Reported {
    imr: u32,
    event_type: u32,
    event: String,
    event_payload: String,
}

#[derive(Serialize)]
struct Dstack {
    report_data: ByteBuf,
    config: String,
}

type Shared = State<Arc<Mutex<Machine>>>;

pub fn serve(machine: Machine, socket: UnixListener) {
    let agent = Router::new()
        .route("/v1/Info", post(info))
        .route("/v1/Attest", post(attest))
        .route("/stand-in/extend", post(extend))
        .with_state(Arc::new(Mutex::new(machine)));
    tokio::spawn(async move { axum::serve(socket, agent).await });
}

/// What every report of this machine shows beside its quote.
fn evidence(machine: &Machine) -> Value {
    machine.report(&"00".repeat(32), json!({}))["attestation"]["evidence"].clone()
}

async fn info(State(machine): Shared) -> Json<Value> {
    Json(json!({ "app_compose": evidence(&machine.lock().unwrap())["app_compose"] }))
}

/// Stands for a program of the machine itself.
async fn extend(State(machine): Shared, Json(entry): Json<Value>) {
    let payload = hex::decode(entry["payload"].as_str().unwrap()).unwrap();
    let mut machine = machine.lock().unwrap();
    machine.extend(entry["event"].as_str().unwrap(), &payload);
}

async fn attest(
    State(machine): Shared,
    Json(question): Json<Value>,
) -> Result<Json<Value>, StatusCode> {
    let asked = question["report_data"].as_str().unwrap_or_default();
    let mut report_data = [0; 64];
    hex::decode_to_slice(asked, &mut report_data).map_err(|_| StatusCode::BAD_REQUEST)?;
    let machine = machine.lock().unwrap();
    let attestation = attestation(&machine, machine.quote(report_data), report_data);
    Ok(Json(json!({ "attestation": hex::encode(attestation) })))
}

/// What dstack's `Attest` returns on this machine, with this quote.
pub fn attestation(machine: &Machine, quote: Vec<u8>, report_data: [u8; 64]) -> Vec<u8> {
    let evidence = evidence(machine);
    let events: Vec<Reported> =
        serde_json::from_str(evidence["event_log"].as_str().unwrap()).unwrap();
    let attestation = Attestation {
        version: 1,
        platform: Kind {
            kind: "tdx",
            data: Tdx {
                quote: ByteBuf::from(quote),
                event_log: events
                    .into_iter()
                    .map(|event| Event {
                        imr: event.imr,
                        event_type: event.event_type,
                        digest: ByteBuf::new(),
                        event: event.event,
                        event_payload: ByteBuf::from(hex::decode(event.event_payload).unwrap()),
                    })
                    .collect(),
            },
        },
        stack: Kind {
            kind: "dstack",
            data: Dstack {
                report_data: ByteBuf::from(report_data),
                config: evidence["vm_config"].as_str().unwrap().into(),
            },
        },
    };
    rmp_serde::to_vec_named(&attestation).unwrap()
}
