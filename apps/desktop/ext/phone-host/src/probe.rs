//! What the device test needs besides the app's own API. Not in an app for users.

use std::{
    hash::{DefaultHasher, Hash, Hasher},
    io::{Read, Write},
    net::TcpStream,
    sync::OnceLock,
};

use base64::{prelude::BASE64_STANDARD, Engine};
use chat_channel::Verifier;
use nsh_core::prelude::*;
use serde::Deserialize;
use uuid::Uuid;

use crate::{
    native::{stored, SECRETS},
    records::{open, seal, Place, SealError},
    secrets::{ACCOUNT_KEY, CREDENTIAL},
};

#[derive(Deserialize)]
struct Samples {
    key: String,
    record: Sample,
    blob: Sample,
}

#[derive(Deserialize)]
struct Sample {
    account: Uuid,
    chat: Uuid,
    record: Option<Uuid>,
    revision: Option<u32>,
    blob: Option<Uuid>,
    content: String,
    ciphertext: String,
}

impl Sample {
    fn place(&self) -> Result<Place, String> {
        match (self.record, self.revision, self.blob) {
            (Some(record), Some(revision), None) => {
                Ok(Place::record(self.account, self.chat, record, revision))
            }
            (None, None, Some(blob)) => Ok(Place::blob(self.account, self.chat, blob)),
            _ => Err("the sample has no place".to_owned()),
        }
    }
}

/// Opens the contract's samples, which libsodium sealed
/// (`services/chat/fixtures/sealed.json`), and refuses them elsewhere.
pub fn replay_samples() -> Result<(), String> {
    let samples: Samples = serde_json::from_str(include_str!(
        "../../../../../services/chat/fixtures/sealed.json"
    ))
    .map_err(|error| error.to_string())?;
    let bytes = |text: &str| {
        BASE64_STANDARD
            .decode(text)
            .map_err(|error| error.to_string())
    };
    let key = bytes(&samples.key)?;
    let (record, blob) = (samples.record.place()?, samples.blob.place()?);
    for (sample, place, elsewhere) in [
        (&samples.record, record, blob),
        (&samples.blob, blob, record),
    ] {
        let sealed = bytes(&sample.ciphertext)?;
        let content = open(&key, place, &sealed).map_err(|error| error.to_string())?;
        if *content != sample.content.as_bytes() {
            return Err("a sample opens to other content".to_owned());
        }
        if open(&key, elsewhere, &sealed) != Err(SealError) {
            return Err("a sample opens at another place".to_owned());
        }
        let again = seal(&key, place, &content).map_err(|error| error.to_string())?;
        if open(&key, place, &again).as_ref() != Ok(&content) {
            return Err("sealed content does not open again".to_owned());
        }
    }
    Ok(())
}

/// The mock service's release, and the test hardware that signs its reports.
#[derive(Deserialize)]
struct Trust {
    release: String,
    collateral: String,
    root: Vec<u8>,
}

static TRUST: OnceLock<Trust> = OnceLock::new();

pub(crate) fn trust_test_hardware(verifier: Verifier) -> Verifier {
    match TRUST.get() {
        Some(trust) => verifier.with_test_root(trust.collateral.clone(), trust.root.clone()),
        None => verifier,
    }
}

fn ask_trust(address: &str) -> std::io::Result<Trust> {
    let mut service = TcpStream::connect(address)?;
    service.write_all(b"GET /mock/trust HTTP/1.0\r\n\r\n")?;
    let mut answer = String::new();
    service.read_to_string(&mut answer)?;
    let (_, body) = answer.split_once("\r\n\r\n").unwrap_or_default();
    Ok(serde_json::from_str(body)?)
}

/// Test helpers.
#[module]
pub struct PhoneProbe;

#[module]
impl PhoneProbe {
    /// Replays the contract's sealed samples on this phone.
    pub async fn replay_samples() -> Result<(), String> {
        replay_samples()
    }

    /// Trusts the hardware of the mock service at `address` from now on, and gives
    /// its release.
    pub async fn trust(address: String) -> Result<String, String> {
        let trust = ask_trust(&address).map_err(|error| error.to_string())?;
        Ok(TRUST.get_or_init(|| trust).release.clone())
    }

    /// Stores a sign-in for the mock service.
    pub async fn sign_in(token: String) -> Result<(), String> {
        let credential = serde_json::json!({ "issuer": "phala", "token": token }).to_string();
        stored(move || SECRETS.write(CREDENTIAL, credential.as_bytes()))
            .await
            .map_err(|error| error.to_string())
    }

    /// A short fingerprint of the phone's key, to see whether it stayed the same.
    pub async fn key_fingerprint() -> Result<Option<String>, String> {
        stored(|| SECRETS.read(ACCOUNT_KEY))
            .await
            .map(|key| {
                key.map(|key| {
                    let mut hasher = DefaultHasher::new();
                    key.hash(&mut hasher);
                    format!("{:016x}", hasher.finish())
                })
            })
            .map_err(|error| error.to_string())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_contracts_samples_open_and_only_at_their_place() {
        super::replay_samples().unwrap();
    }
}
