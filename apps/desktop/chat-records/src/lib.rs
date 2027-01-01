//! Sealing the content of records and images with a chat's key, as
//! `services/chat/openapi.yaml` defines it: `version (1) || nonce (24) ||
//! XChaCha20-Poly1305 output`, with the place of the content as associated data.
//! There, `account` is the id of the vault.

#[cfg(target_arch = "wasm32")]
mod web;

use chacha20poly1305::{
    aead::{Aead, Generate, Payload},
    KeyInit, XChaCha20Poly1305, XNonce,
};
use serde::Serialize;
use uuid::Uuid;
use zeroize::Zeroizing;

const VERSION: u8 = 1;
const NONCE: usize = 24;

/// Where sealed content belongs. It opens nowhere else.
///
/// Serialized as RFC 8785 canonical JSON: the members are in sorted order, and
/// ids and small integers have one form only.
#[derive(Clone, Copy, Serialize)]
#[serde(untagged)]
pub enum Place {
    Record {
        #[serde(rename = "account")]
        vault: Uuid,
        chat: Uuid,
        record: Uuid,
        revision: u32,
        v: u8,
    },
    Blob {
        #[serde(rename = "account")]
        vault: Uuid,
        blob: Uuid,
        chat: Uuid,
        v: u8,
    },
}

impl Place {
    pub fn record(vault: Uuid, chat: Uuid, record: Uuid, revision: u32) -> Self {
        Self::Record {
            vault,
            chat,
            record,
            revision,
            v: VERSION,
        }
    }

    pub fn blob(vault: Uuid, chat: Uuid, blob: Uuid) -> Self {
        Self::Blob {
            vault,
            blob,
            chat,
            v: VERSION,
        }
    }

    fn associated_data(&self) -> Result<Vec<u8>, SealError> {
        serde_json::to_vec(self).map_err(|_| SealError)
    }
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
#[error("The content does not open with this key at this place.")]
pub struct SealError;

pub fn seal(key: &[u8], place: Place, content: &[u8]) -> Result<Vec<u8>, SealError> {
    let nonce = XNonce::generate();
    let payload = Payload {
        msg: content,
        aad: &place.associated_data()?,
    };
    let sealed = cipher(key)?
        .encrypt(&nonce, payload)
        .map_err(|_| SealError)?;
    Ok([&[VERSION][..], &nonce, &sealed].concat())
}

pub fn open(key: &[u8], place: Place, sealed: &[u8]) -> Result<Zeroizing<Vec<u8>>, SealError> {
    let (&version, rest) = sealed.split_first().ok_or(SealError)?;
    let (nonce, ciphertext) = rest.split_at_checked(NONCE).ok_or(SealError)?;
    if version != VERSION {
        return Err(SealError);
    }
    let nonce = XNonce::try_from(nonce).map_err(|_| SealError)?;
    let payload = Payload {
        msg: ciphertext,
        aad: &place.associated_data()?,
    };
    cipher(key)?
        .decrypt(&nonce, payload)
        .map(Zeroizing::new)
        .map_err(|_| SealError)
}

fn cipher(key: &[u8]) -> Result<XChaCha20Poly1305, SealError> {
    XChaCha20Poly1305::new_from_slice(key).map_err(|_| SealError)
}

#[cfg(test)]
mod tests {
    use base64::{engine::general_purpose::STANDARD, Engine as _};

    use super::*;

    #[test]
    fn content_opens_only_unchanged_with_its_key_and_at_its_place() {
        let [account, chat, id, other] = [1, 2, 3, 4].map(Uuid::from_u128);
        let place = Place::record(account, chat, id, 5);
        let sealed = seal(&[7; 32], place, "你好".as_bytes()).unwrap();
        assert_eq!(
            open(&[7; 32], place, &sealed).unwrap()[..],
            *"你好".as_bytes()
        );

        assert!(open(&[8; 32], place, &sealed).is_err());
        for elsewhere in [
            Place::record(other, chat, id, 5),
            Place::record(account, other, id, 5),
            Place::record(account, chat, other, 5),
            Place::record(account, chat, id, 4),
            Place::blob(account, chat, id),
        ] {
            assert!(open(&[7; 32], elsewhere, &sealed).is_err());
        }
        for at in 0..sealed.len() {
            let mut edited = sealed.clone();
            edited[at] ^= 1;
            assert!(open(&[7; 32], place, &edited).is_err(), "byte {at}");
            assert!(open(&[7; 32], place, &sealed[..at]).is_err(), "cut at {at}");
        }
    }

    /// `sealed.json` was made with another library, libsodium.
    #[test]
    fn what_the_service_seals_opens_here() {
        let fixture = include_str!("../../../../services/chat/fixtures/sealed.json");
        let fixture: serde_json::Value = serde_json::from_str(fixture).unwrap();
        let bytes = |value: &serde_json::Value| STANDARD.decode(value.as_str().unwrap()).unwrap();
        let id = |value: &serde_json::Value| value.as_str().unwrap().parse::<Uuid>().unwrap();
        let (record, blob) = (&fixture["record"], &fixture["blob"]);
        let of_record = Place::record(
            id(&record["account"]),
            id(&record["chat"]),
            id(&record["record"]),
            3,
        );
        let of_blob = Place::blob(id(&blob["account"]), id(&blob["chat"]), id(&blob["blob"]));
        for (sealed, place) in [(record, of_record), (blob, of_blob)] {
            let opened = open(
                &bytes(&fixture["key"]),
                place,
                &bytes(&sealed["ciphertext"]),
            );
            assert_eq!(
                opened.unwrap()[..],
                *sealed["content"].as_str().unwrap().as_bytes()
            );
        }
    }

    /// What version 1 left in people's vaults. The file never changes.
    #[test]
    fn what_version_1_sealed_opens_for_good() {
        let frozen = include_str!("../../../../services/chat/fixtures/frozen/v1.json");
        let frozen: serde_json::Value = serde_json::from_str(frozen).unwrap();
        let bytes = |value: &serde_json::Value| STANDARD.decode(value.as_str().unwrap()).unwrap();
        let id = |value: &serde_json::Value| value.as_str().unwrap().parse::<Uuid>().unwrap();
        let vault = id(&frozen["vault"]);
        for chat in frozen["chats"].as_array().unwrap() {
            let key = bytes(&chat["chat_key"]);
            for record in chat["records"].as_array().unwrap() {
                let revision = record["revision"].as_u64().unwrap() as u32;
                let place = Place::record(vault, id(&chat["id"]), id(&record["id"]), revision);
                let content = open(&key, place, &bytes(&record["ciphertext"])).unwrap();
                let content: serde_json::Value = serde_json::from_slice(&content).unwrap();
                assert_eq!(content, record["content"]);
            }
            for blob in chat["blobs"].as_array().unwrap() {
                let place = Place::blob(vault, id(&chat["id"]), id(&blob["id"]));
                let content = open(&key, place, &bytes(&blob["ciphertext"])).unwrap();
                assert_eq!(content[..], *blob["content"].as_str().unwrap().as_bytes());
            }
        }
    }
}
