//! `cargo run -p aci-client --example release_list -- <url> <root.json> <state directory>`
//! fetches a release list as clients do, and prints what it accepts.

use aci_client::aci::release_list::ReleaseList;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let [url, root, state] = &args[..] else {
        return Err("usage: release_list <url> <root.json> <state directory>".into());
    };
    let list = ReleaseList {
        url: url.clone(),
        root: std::fs::read(root)?,
        state: state.into(),
    };
    let listed = list.fetch().await?;
    if listed.gateways.is_empty() {
        println!("no gateway release is listed");
    }
    for release in &listed.gateways {
        println!("{}", release.name());
    }
    let left = listed
        .expires
        .duration_since(std::time::SystemTime::now())?;
    println!("valid for {} hours", left.as_secs() / 3600);
    Ok(())
}
