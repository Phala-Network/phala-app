//! `cargo run --example mock-service --features mock-service -- 127.0.0.1:8790`

#[path = "../tests/mock/mod.rs"]
mod mock;

#[tokio::main]
async fn main() -> std::io::Result<()> {
    let address = std::env::args().nth(1);
    let address = address.as_deref().unwrap_or("127.0.0.1:8790");
    let listener = tokio::net::TcpListener::bind(address).await?;
    println!("mock chat service on http://{}", listener.local_addr()?);
    axum::serve(listener, mock::Service::new().router()).await
}
