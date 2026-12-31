//! Sealing stored content with a chat's key: XChaCha20-Poly1305, with the place
//! of the content as associated data. The stored form is
//! `version (1) || nonce (24) || ciphertext and tag`.

use chacha20poly1305::{
    AeadInOut, KeyInit, XChaCha20Poly1305, XNonce,
    aead::{Aead, Payload},
};
use hkdf::Hkdf;
use serde::Serialize;
use sha2::Sha256;
use uuid::Uuid;
use zeroize::Zeroizing;

const VERSION: u8 = 1;
const NONCE_LEN: usize = 24;
/// What sealing adds to the content.
pub const OVERHEAD: usize = 1 + NONCE_LEN + 16;

/// Where a record belongs. A sealed record opens nowhere else.
///
/// It is serialized as RFC 8785 (JCS) canonical JSON: the members are in
/// sorted order, and ids and small integers have one form only.
#[derive(Clone, Copy, Serialize)]
pub struct RecordPlace {
    /// The vault, under the name the format gives it.
    account: Uuid,
    chat: Uuid,
    record: Uuid,
    revision: i64,
    v: u8,
}

impl RecordPlace {
    pub fn new(vault: Uuid, chat: Uuid, record: Uuid, revision: i64) -> Self {
        Self {
            account: vault,
            chat,
            record,
            revision,
            v: VERSION,
        }
    }
}

/// Where a blob belongs, in the same form.
#[derive(Clone, Copy, Serialize)]
pub struct BlobPlace {
    account: Uuid,
    blob: Uuid,
    chat: Uuid,
    v: u8,
}

impl BlobPlace {
    pub fn new(vault: Uuid, chat: Uuid, blob: Uuid) -> Self {
        Self {
            account: vault,
            blob,
            chat,
            v: VERSION,
        }
    }
}

pub trait Place: Serialize {
    fn associated_data(&self) -> Vec<u8> {
        serde_json::to_vec(self).expect("ids and integers serialize")
    }
}

impl Place for RecordPlace {}
impl Place for BlobPlace {}

#[derive(Debug, thiserror::Error)]
#[error("the content does not open with this key at this place")]
pub struct OpenError;

/// The key of one chat, or of what is stored like one, wiped when dropped.
pub struct ChatKey(Zeroizing<[u8; 32]>);

impl ChatKey {
    pub fn new(key: Zeroizing<[u8; 32]>) -> Self {
        Self(key)
    }

    /// What the gateway is told so that it finds the model's cache of this chat. It
    /// says nothing of the key, nor of any id.
    pub fn cache_key(&self) -> String {
        let mut name = [0; 16];
        Hkdf::<Sha256>::new(None, &self.0[..])
            .expand(b"phala-chat prompt cache v1", &mut name)
            .expect("16 bytes are not too many");
        hex::encode(name)
    }

    /// The secret that opens the computer with this TLS key to its owner. No other
    /// computer learns anything from it.
    pub fn computer_secret(&self, tls_key: &str) -> Zeroizing<String> {
        let mut secret = Zeroizing::new([0; 32]);
        Hkdf::<Sha256>::new(None, &self.0[..])
            .expand_multi_info(
                &[b"phala-chat computer owner v1", tls_key.as_bytes()],
                &mut secret[..],
            )
            .expect("32 bytes are not too many");
        Zeroizing::new(hex::encode(&secret[..]))
    }

    pub fn seal(&self, place: impl Place, content: &[u8]) -> Vec<u8> {
        let mut nonce = [0; NONCE_LEN];
        getrandom::fill(&mut nonce).expect("the system has randomness");
        // In one piece of memory, as a file may be large.
        let mut sealed = Vec::with_capacity(content.len() + OVERHEAD);
        sealed.push(VERSION);
        sealed.extend_from_slice(&nonce);
        sealed.extend_from_slice(content);
        let tag = self
            .cipher()
            .encrypt_inout_detached(
                &XNonce::from(nonce),
                &place.associated_data(),
                (&mut sealed[1 + NONCE_LEN..]).into(),
            )
            .expect("the content is far below the cipher's limit");
        sealed.extend_from_slice(&tag);
        sealed
    }

    pub fn open(&self, place: impl Place, sealed: &[u8]) -> Result<Zeroizing<Vec<u8>>, OpenError> {
        let (&version, rest) = sealed.split_first().ok_or(OpenError)?;
        let (nonce, ciphertext) = rest.split_first_chunk::<NONCE_LEN>().ok_or(OpenError)?;
        if version != VERSION {
            return Err(OpenError);
        }
        let payload = Payload {
            msg: ciphertext,
            aad: &place.associated_data(),
        };
        self.cipher()
            .decrypt(&XNonce::from(*nonce), payload)
            .map(Zeroizing::new)
            .map_err(|_| OpenError)
    }

    fn cipher(&self) -> XChaCha20Poly1305 {
        XChaCha20Poly1305::new_from_slice(&self.0[..]).expect("the key is 32 bytes")
    }
}

#[cfg(test)]
mod tests {
    use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};

    use super::*;

    #[test]
    fn a_record_opens_only_unchanged_and_at_its_own_place() {
        let key = ChatKey::new(Zeroizing::new([7; 32]));
        let [vault, chat, record, other] = [1, 2, 3, 4].map(Uuid::from_u128);
        let place = RecordPlace::new(vault, chat, record, 5);
        let sealed = key.seal(place, b"hello");
        assert_eq!(sealed.len(), 5 + OVERHEAD);
        assert_eq!(&key.open(place, &sealed).unwrap()[..], b"hello");

        for elsewhere in [
            RecordPlace::new(other, chat, record, 5),
            RecordPlace::new(vault, other, record, 5),
            RecordPlace::new(vault, chat, other, 5),
            RecordPlace::new(vault, chat, record, 4),
        ] {
            assert!(key.open(elsewhere, &sealed).is_err());
        }
        for at in 0..sealed.len() {
            let mut edited = sealed.clone();
            edited[at] ^= 1;
            assert!(key.open(place, &edited).is_err(), "byte {at}");
        }
        assert!(
            ChatKey::new(Zeroizing::new([8; 32]))
                .open(place, &sealed)
                .is_err()
        );
    }

    #[test]
    fn the_associated_data_is_the_documented_form() {
        let [vault, chat, record] = [1, 2, 3].map(Uuid::from_u128);
        assert_eq!(
            String::from_utf8(RecordPlace::new(vault, chat, record, 5).associated_data()).unwrap(),
            r#"{"account":"00000000-0000-0000-0000-000000000001","chat":"00000000-0000-0000-0000-000000000002","record":"00000000-0000-0000-0000-000000000003","revision":5,"v":1}"#,
        );
    }

    #[test]
    fn what_another_library_sealed_opens() {
        let vector: serde_json::Value =
            serde_json::from_str(include_str!("../fixtures/sealed.json")).unwrap();
        let bytes = |value: &serde_json::Value| BASE64.decode(value.as_str().unwrap()).unwrap();
        let key = ChatKey::new(Zeroizing::new(bytes(&vector["key"]).try_into().unwrap()));
        let record = &vector["record"];
        let id = |name: &str| record[name].as_str().unwrap().parse().unwrap();
        let revision = record["revision"].as_i64().unwrap();
        let place = RecordPlace::new(id("account"), id("chat"), id("record"), revision);
        let content = key.open(place, &bytes(&record["ciphertext"])).unwrap();
        assert_eq!(content[..], *record["content"].as_str().unwrap().as_bytes());

        let blob = &vector["blob"];
        let id = |name: &str| blob[name].as_str().unwrap().parse().unwrap();
        let place = BlobPlace::new(id("account"), id("chat"), id("blob"));
        let content = key.open(place, &bytes(&blob["ciphertext"])).unwrap();
        assert_eq!(content[..], *blob["content"].as_str().unwrap().as_bytes());
    }
}
