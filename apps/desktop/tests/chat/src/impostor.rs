//! Services that a client must refuse: requests to them can be opened by somebody
//! else than the machine in the report that they show.

use std::{collections::HashMap, sync::Arc, time::SystemTime};

use aci_ohttp::{
    CHUNKED_RESPONSE, KEYS, OHTTP_GATEWAY_PATH, OhttpGatewayKey, inner_request, open_chunked,
    sealed_chunks,
};
use axum::{
    Json, Router,
    body::{Body, Bytes},
    extract::{Query, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::json;
use test_hardware::Machine;
use tokio::net::TcpListener;
use tower_http::cors::CorsLayer;

struct Impostor {
    /// What it opens requests with.
    key: OhttpGatewayKey,
    /// The key in its report.
    listed: OhttpGatewayKey,
    machine: Machine,
}

/// Its report lists the key that it holds, or that of another service.
pub async fn serve(machine: Machine, own_key: bool) -> String {
    let key = |seed| OhttpGatewayKey::derive("impostor", &[seed; 32]).unwrap();
    let impostor = Impostor {
        key: key(1),
        listed: key(if own_key { 1 } else { 2 }),
        machine,
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("http://{}", listener.local_addr().unwrap());
    let router = Router::new()
        .route(OHTTP_GATEWAY_PATH, get(keys).post(answer))
        .layer(CorsLayer::permissive())
        .with_state(Arc::new(impostor));
    tokio::spawn(async move { axum::serve(listener, router).await });
    address
}

async fn keys(State(impostor): State<Arc<Impostor>>) -> Response {
    ([(header::CONTENT_TYPE, KEYS)], impostor.key.key_list()).into_response()
}

async fn answer(State(impostor): State<Arc<Impostor>>, sealed: Bytes) -> Response {
    let Ok((plain, sealer)) = open_chunked(impostor.key.server(), &sealed).await else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let (request, _) = inner_request(&plain, Some("127.0.0.1")).expect("a well-formed request");
    let answer = if request.uri().path() == "/v1/aci/attestation" {
        let query: Query<HashMap<String, String>> = Query::try_from_uri(request.uri()).unwrap();
        impostor.report(&query["nonce"]).into_response()
    } else {
        StatusCode::OK.into_response()
    };
    let chunks = sealed_chunks(sealer, std::future::ready(answer));
    let kind = [(header::CONTENT_TYPE, CHUNKED_RESPONSE)];
    (kind, Body::from_stream(chunks)).into_response()
}

impl Impostor {
    fn report(&self, nonce: &str) -> Json<serde_json::Value> {
        let now = SystemTime::UNIX_EPOCH.elapsed().unwrap().as_secs();
        let keyset = json!({
            "subject": null,
            "not_after": now + 3600,
            "receipt_signing_keys": [],
            "e2ee_public_keys": [{
                "key_id": "test",
                "algo": "ohttp-mlkem768-x25519-hkdf-sha256-aes-256-gcm",
                "public_key": hex::encode(self.listed.encoded_config()),
            }],
            "tls_public_keys": [],
        });
        Json(self.machine.report(nonce, keyset))
    }
}
