//! `cargo run -p aci-client --example release_entries -- <targets directory>`
//! reads the entries of a release list as clients do, before anybody signs them.
//! Clients refuse the whole list for one entry that they do not understand.

use std::fs;

use aci_client::aci::verifier::GatewayRelease;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let directory = std::env::args()
        .nth(1)
        .ok_or("usage: release_entries <targets directory>")?;
    for entry in fs::read_dir(directory)? {
        let path = entry?.path();
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        if !name.starts_with("gateway-") {
            return Err(format!("no client reads an entry named {name}").into());
        }
        let release = fs::read(&path)
            .map_err(|error| error.to_string())
            .and_then(|file| GatewayRelease::parse(&file).map_err(|error| error.to_string()))
            .map_err(|error| format!("{name}: {error}"))?;
        if name != format!("{}.json", release.name()) {
            return Err(format!("{name} is the entry of {}", release.name()).into());
        }
        println!("{name} is understood");
    }
    Ok(())
}
