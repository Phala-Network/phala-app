//! What an operator does in the database before an update: marks an instance, by
//! its address in the body, and takes the mark away again.

use std::net::SocketAddr;

use axum::{Router, extract::State, routing::put};
use sqlx::PgPool;
use tokio::net::TcpListener;

pub async fn serve(database: PgPool) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router = Router::new()
        .route("/draining", put(mark).delete(unmark))
        .with_state(database);
    tokio::spawn(async move { axum::serve(listener, router).await });
    address
}

async fn mark(State(database): State<PgPool>, instance: String) {
    change(
        &database,
        "insert into draining (instance) values ($1)",
        &instance,
    )
    .await;
}

async fn unmark(State(database): State<PgPool>, instance: String) {
    change(
        &database,
        "delete from draining where instance = $1",
        &instance,
    )
    .await;
}

async fn change(database: &PgPool, statement: &'static str, instance: &str) {
    let changed = sqlx::query(statement).bind(instance);
    changed.execute(database).await.unwrap();
}
