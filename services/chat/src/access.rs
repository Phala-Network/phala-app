//! The access secret. It shows that a device holds the account key, because it
//! is derived from it: a sign-in key alone opens nothing.

use axum::http::HeaderMap;
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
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
        Sha256::digest(&self.0[..]).ct_eq(verifier).into()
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
