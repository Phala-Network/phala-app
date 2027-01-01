//! `cargo run -p aci-client --example release_list -- <url> <root.json> <state directory> [measurements.json]`
//! fetches a release list as clients do, and prints what it accepts. It fails if
//! the list does not hold, or does not have the release of the given file.

use aci_client::aci::release_list::ReleaseList;
use aci_client::aci::verifier::GatewayRelease;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let [url, root, state, wanted @ ..] = &args[..] else {
        return Err(
            "usage: release_list <url> <root.json> <state directory> [measurements.json]".into(),
        );
    };
    let list = ReleaseList {
        url: url.clone(),
        root: std::fs::read(root)?,
        state: state.into(),
    };
    let listed = list.fetch().await?;
    let releases = [listed.gateways, listed.services].concat();
    if releases.is_empty() {
        println!("no release is listed");
    }
    for release in &releases {
        println!("{}", release.name());
    }
    let left = listed
        .expires
        .duration_since(std::time::SystemTime::now())?;
    println!("valid for {} hours", left.as_secs() / 3600);
    for file in wanted {
        let release = GatewayRelease::parse(&std::fs::read(file)?)?;
        if !releases.contains(&release) {
            return Err(format!("{file} is not listed").into());
        }
        println!("{file} is listed");
    }
    Ok(())
}
