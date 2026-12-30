//! Sealing the content of records and images with a chat's key, as
//! `services/chat/openapi.yaml` defines it: `version (1) || nonce (24) ||
//! XChaCha20-Poly1305 output`, with the place of the content as associated data.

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
        account: Uuid,
        chat: Uuid,
        record: Uuid,
        revision: u32,
        v: u8,
    },
    Blob {
        account: Uuid,
        blob: Uuid,
        chat: Uuid,
        v: u8,
    },
}

impl Place {
    pub fn record(account: Uuid, chat: Uuid, record: Uuid, revision: u32) -> Self {
        Self::Record {
            account,
            chat,
            record,
            revision,
            v: VERSION,
        }
    }

    pub fn blob(account: Uuid, chat: Uuid, blob: Uuid) -> Self {
        Self::Blob {
            account,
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
    seal_with(key, &place.associated_data()?, content)
}

pub fn open(key: &[u8], place: Place, sealed: &[u8]) -> Result<Zeroizing<Vec<u8>>, SealError> {
    open_with(key, &place.associated_data()?, sealed)
}

pub(crate) fn seal_with(key: &[u8], place: &[u8], content: &[u8]) -> Result<Vec<u8>, SealError> {
    let nonce = XNonce::generate();
    let payload = Payload {
        msg: content,
        aad: place,
    };
    let sealed = cipher(key)?
        .encrypt(&nonce, payload)
        .map_err(|_| SealError)?;
    Ok([&[VERSION][..], &nonce, &sealed].concat())
}

pub(crate) fn open_with(
    key: &[u8],
    place: &[u8],
    sealed: &[u8],
) -> Result<Zeroizing<Vec<u8>>, SealError> {
    let (&version, rest) = sealed.split_first().ok_or(SealError)?;
    let (nonce, ciphertext) = rest.split_at_checked(NONCE).ok_or(SealError)?;
    if version != VERSION {
        return Err(SealError);
    }
    let nonce = XNonce::try_from(nonce).map_err(|_| SealError)?;
    let payload = Payload {
        msg: ciphertext,
        aad: place,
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
}
