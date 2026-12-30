//! The service on this machine, with a stand-in for the gateway and the
//! issuers. It sends a message, leaves, comes back and reads the reply.
//!
//! `DATABASE_URL=postgres://… cargo run --example local` shows that and ends;
//! with `-- serve` it then keeps serving on 127.0.0.1:8790. Nothing here is
//! attested, and the stand-ins take any credential `sk-<name>`: for
//! development only.

#[path = "../tests/common/mod.rs"]
mod common;

use std::time::Duration;

use chat_service::Timing;
use common::{ChatOnDevice, Device, config, serve, text_of, upstream};
use sqlx::PgPool;
use tokio::net::TcpListener;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().with_target(false).init();
    let pool = PgPool::connect(&std::env::var("DATABASE_URL")?).await?;
    let upstream = upstream().await;
    let listener = TcpListener::bind("127.0.0.1:8790").await?;
    let config = config(listener.local_addr()?, &upstream, Timing::default());
    let address = serve(listener, config, pool.clone()).await;
    println!("The service listens on http://{address}");

    let laptop = Device::new(address, "redpill", &format!("sk-{}", uuid::Uuid::new_v4())).await;
    laptop.make_vault().await;
    let chat = ChatOnDevice::new(&laptop);
    let (run, reply, start) = chat.first_run("slow", "Hello");
    let path = format!("/v1/runs/{run}");
    println!("Start: {}", laptop.put(&path, &start).await.json().await);
    let mut stream = laptop.follow(run, 0).await;
    for _ in 0..5 {
        println!(
            "Laptop reads: {}",
            stream.event().await.ok_or("the stream ended")?
        );
    }
    drop(stream);
    println!("The laptop closes the page. Nobody is connected for five seconds.");
    tokio::time::sleep(Duration::from_secs(5)).await;

    let phone = laptop.at(address).await;
    println!(
        "The phone comes back: {}",
        phone.get(&path).await.json().await
    );
    let sealed = chat.stored(&phone, reply).await;
    let shown = sealed["ciphertext"].as_str().ok_or("no ciphertext")?;
    println!("Stored: revision {}, {}…", sealed["revision"], &shown[..60]);
    let opened = chat.read(&phone, reply).await;
    println!(
        "Opened with the chat's key: {} / {}",
        opened["title"], opened["status"]
    );
    println!("{}", text_of(&opened));

    if std::env::args().nth(1).as_deref() == Some("serve") {
        std::future::pending::<()>().await;
    }
    Ok(())
}
