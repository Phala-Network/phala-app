//! The access secret. It shows that a device holds the account key, because it
//! is derived from it: a sign-in key alone opens nothing.

use std::sync::Arc;

use axum::http::HeaderMap;
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use hkdf::Hkdf;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use uuid::Uuid;
use zeroize::Zeroizing;

pub const HEADER: &str = "x-access-secret";

pub struct AccessSecret(Zeroizing<[u8; 32]>);

impl AccessSecret {
    /// None if it is missing, or none.
    pub fn from_headers(headers: &HeaderMap) -> Option<Self> {
        let mut secret = Zeroizing::new([0; 32]);
        let written = BASE64.decode_slice(headers.get(HEADER)?.as_bytes(), &mut secret[..]);
        (written == Ok(32)).then_some(Self(secret))
    }

    /// Whether this is the secret of which only the hash is stored.
    pub fn opens(&self, verifier: &[u8]) -> bool {
        self.verifier().ct_eq(verifier).into()
    }

    pub fn verifier(&self) -> [u8; 32] {
        Sha256::digest(&self.0[..]).into()
    }

    /// What is stored when its holder deletes this vault. Nobody else can make it,
    /// not even with the database.
    pub fn deletion_mark(&self, vault: Uuid) -> [u8; 32] {
        let mut mark = [0; 32];
        Hkdf::<Sha256>::from_prk(&self.0[..])
            .expect("the secret is long enough")
            .expand(
                format!("phala-chat deleted v1|{vault}").as_bytes(),
                &mut mark,
            )
            .expect("the mark is short enough");
        mark
    }
}

/// Who a request comes from, by what the request itself proved: its credential
/// to the issuer, and its secret. Nothing here is from the database.
#[derive(Clone)]
pub struct Owner {
    issuer: &'static str,
    subject: Arc<str>,
    verifier: [u8; 32],
}

impl Owner {
    pub fn new(issuer: &'static str, subject: Arc<str>, secret: &AccessSecret) -> Self {
        Self {
            issuer,
            subject,
            verifier: secret.verifier(),
        }
    }

    pub fn person(&self) -> (&'static str, &str) {
        (self.issuer, &self.subject)
    }

    pub fn is(&self, other: &Self) -> bool {
        self.issuer == other.issuer
            && self.subject == other.subject
            && bool::from(self.verifier.ct_eq(&other.verifier))
    }

    #[cfg(test)]
    pub fn alice() -> Self {
        Self::new(
            "redpill",
            "alice".into(),
            &AccessSecret(Zeroizing::new([1; 32])),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn the_shared_sample_opens_its_verifier_and_no_other() {
        let sample: Value = serde_json::from_str(include_str!("../fixtures/access.json")).unwrap();
        let shown = |secret: &str| {
            let headers = HeaderMap::from_iter([(
                axum::http::HeaderName::from_static(HEADER),
                secret.parse().unwrap(),
            )]);
            AccessSecret::from_headers(&headers)
        };
        let verifier = hex::decode(sample["access_verifier"].as_str().unwrap()).unwrap();
        let secret = shown(sample["access_secret"].as_str().unwrap()).unwrap();
        assert!(secret.opens(&verifier));
        assert!(!secret.opens(&[0; 32]));
        assert!(!secret.opens(&[]));
        assert!(!shown(&BASE64.encode([0; 32])).unwrap().opens(&verifier));
        assert!(shown(&BASE64.encode([0; 31])).is_none());
        assert!(shown("").is_none());
    }
}
