//! A push service. It tells anybody what it was sent: for which device, and how much.

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::{Json, Router, http::StatusCode, routing::get};
use tokio::net::TcpListener;

type Sent = Arc<Mutex<Vec<(String, usize)>>>;

pub async fn serve() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router = Router::new()
        .route("/push/{device}", get(sent).post(push))
        .with_state(Sent::default());
    tokio::spawn(async move { axum::serve(listener, router).await });
    address
}

async fn push(State(all): State<Sent>, Path(device): Path<String>, body: Bytes) -> StatusCode {
    all.lock().unwrap().push((device, body.len()));
    StatusCode::CREATED
}

async fn sent(State(all): State<Sent>, Path(device): Path<String>) -> Json<Vec<usize>> {
    let all = all.lock().unwrap();
    let own = all.iter().filter(|(name, _)| *name == device);
    Json(own.map(|(_, length)| *length).collect())
}
