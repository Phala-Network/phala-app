//! dstack's guest agent (`dstack.guest.v1`) of a test machine, as a program on it asks.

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

pub fn serve(machine: Machine, socket: UnixListener) {
    let agent = Router::new()
        .route("/v1/Info", post(info))
        .route("/v1/Attest", post(attest))
        .with_state(machine);
    tokio::spawn(async move { axum::serve(socket, agent).await });
}

/// What every report of this machine shows beside its quote.
fn evidence(machine: &Machine) -> Value {
    machine.report(&"00".repeat(32), json!({}))["attestation"]["evidence"].clone()
}

async fn info(State(machine): State<Machine>) -> Json<Value> {
    Json(json!({ "app_compose": evidence(&machine)["app_compose"] }))
}

async fn attest(
    State(machine): State<Machine>,
    Json(question): Json<Value>,
) -> Result<Json<Value>, StatusCode> {
    let asked = question["report_data"].as_str().unwrap_or_default();
    let mut report_data = [0; 64];
    hex::decode_to_slice(asked, &mut report_data).map_err(|_| StatusCode::BAD_REQUEST)?;
    let evidence = evidence(&machine);
    let events: Vec<Reported> =
        serde_json::from_str(evidence["event_log"].as_str().unwrap()).unwrap();
    let attestation = Attestation {
        version: 1,
        platform: Kind {
            kind: "tdx",
            data: Tdx {
                quote: ByteBuf::from(machine.quote(report_data)),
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
    let attestation = rmp_serde::to_vec_named(&attestation).unwrap();
    Ok(Json(json!({ "attestation": hex::encode(attestation) })))
}
