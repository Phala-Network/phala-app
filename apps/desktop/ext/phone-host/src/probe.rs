//! What the device test needs besides the apps' own API. Not in an app for users.

use std::{
    io::{Read, Write},
    net::TcpStream,
    path::Path,
};

use chat_channel::on_network;
use nsh_core::{cache_dir, prelude::*};
use serde::Deserialize;

/// Asks the mock service at `address` for its hardware, which chat-host then trusts, and its release.
fn trust(address: &str, folder: &Path) -> std::io::Result<String> {
    #[derive(Deserialize)]
    struct Trust {
        release: String,
    }
    let mut service = TcpStream::connect(address)?;
    service.write_all(b"GET /mock/trust HTTP/1.0\r\n\r\n")?;
    let mut answer = String::new();
    service.read_to_string(&mut answer)?;
    let (_, trust) = answer.split_once("\r\n\r\n").unwrap_or_default();
    std::fs::create_dir_all(folder)?;
    let file = folder.join("test-root.json");
    std::fs::write(&file, trust)?;
    std::env::set_var("CHAT_TEST_ROOT", file);
    Ok(serde_json::from_str::<Trust>(trust)?.release)
}

/// Test helpers.
#[module]
pub struct PhoneProbe;

#[module]
impl PhoneProbe {
    /// Trusts the hardware of the mock service at `address` from now on, and gives
    /// its release.
    pub async fn trust(address: String) -> Result<String, String> {
        let folder = cache_dir().ok_or("There is no place for files.")?;
        aside(move || trust(&address, &folder).map_err(|error| error.to_string())).await
    }

    /// Signs in to the mock service, as the account `probe`.
    pub async fn sign_in(token: String) -> Result<(), String> {
        aside(|| {
            let credential = chat_host::Credential {
                issuer: "phala".to_owned(),
                token: token.into(),
            };
            chat_host::keep_sign_in("probe".to_owned(), None, "probe".to_owned(), credential)
        })
        .await
    }

    pub async fn sign_out() -> Result<(), String> {
        aside(|| chat_host::forget_keys(&chat_host::forget_sign_in()?)).await
    }
}

async fn aside<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    on_network(async move { tokio::task::spawn_blocking(work).await })
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?
}
