//! The search provider. It finds one page for everything.

use std::net::SocketAddr;

use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use tokio::net::TcpListener;

pub async fn serve() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router = Router::new().route("/search", post(search));
    tokio::spawn(async move { axum::serve(listener, router).await });
    address
}

async fn search(Json(asked): Json<Value>) -> Json<Value> {
    let title = format!("About {}", asked["query"].as_str().unwrap());
    Json(json!({ "results": [
        { "url": "https://example.com/tides", "title": title, "text": "High at noon.", "publishedDate": "2026-12-29T00:00:00.000Z" },
    ] }))
}
