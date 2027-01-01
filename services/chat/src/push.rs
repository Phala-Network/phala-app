//! Tells a person's devices that something is ready while Phala is in front on none of them.
//! A push service wakes the device. It is outside verified hardware, so it gets an
//! address and nothing else: the message is empty, and the device itself writes the one
//! sentence that it always shows. With an address and the key alone nobody can make a
//! device show anything else.
//!
//! Whatever ends without its user may call `notify`: now a reply, later a scheduled task.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::future::join_all;
use p256::ecdsa::{Signature, SigningKey, signature::Signer};
use reqwest::{Client, StatusCode, Url, header};
use serde_json::json;
use tokio::sync::Semaphore;
use tokio::time::sleep;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::allowances::Allowance;
use crate::store::{self, PushAddress};
use crate::{App, now};

/// Devices of a vault. One more replaces the one that was heard of least recently.
pub const DEVICES: i64 = 20;
pub const ADDRESS_LENGTH: usize = 2048;
/// How long a push service keeps the message for a device that is off.
const KEPT: Duration = Duration::from_secs(24 * 60 * 60);
const TIME: Duration = Duration::from_secs(10);
/// Notices on their way.
const NOTICES: usize = 64;
/// RFC 8292 allows a day at most. Apple wants a token to be used for an hour or longer.
const TOKEN_TIME: u64 = 12 * 60 * 60;
/// Push services whose tokens are kept. Microsoft has one host for each region.
const TOKENS: usize = 100;
/// Those of Chrome and Edge for Android, Firefox, Safari, and Edge. The browser names the
/// address, and the service asks no other host for anybody.
const HOSTS: [&str; 4] = [
    "fcm.googleapis.com",
    "updates.push.services.mozilla.com",
    ".push.apple.com",
    ".notify.windows.com",
];

/// Web Push (RFC 8030), with a key that says who sends (VAPID, RFC 8292).
pub struct PushConfig {
    /// A secret, the same on all instances: 32 bytes in base64url. Browsers bind an address
    /// to it. With both, somebody could wake a device and make it show the sentence.
    pub key: Zeroizing<String>,
    /// Whom a push service may write to: a `mailto:` or `https:` address.
    pub contact: String,
    pub services: PushServices,
}

pub enum PushServices {
    /// Those of the browsers.
    Known,
    /// The one at this origin, for tests.
    #[cfg(feature = "stand-ins")]
    StandIn(String),
}

#[derive(Debug, thiserror::Error)]
#[error("the key or the contact for Web Push is none")]
pub struct PushConfigError;

pub struct Push {
    key: SigningKey,
    public: String,
    contact: String,
    services: PushServices,
    http: Client,
    /// By origin: until when a token holds, and the header with it.
    tokens: Mutex<HashMap<String, (u64, String)>>,
    places: Arc<Semaphore>,
}

enum Answer {
    Sent,
    /// The browser or its user ended it.
    Gone,
    Failed(Option<StatusCode>),
}

impl Push {
    pub fn new(config: PushConfig, http: Client) -> Result<Self, PushConfigError> {
        let bytes = Zeroizing::new(
            URL_SAFE_NO_PAD
                .decode(config.key.trim())
                .map_err(|_| PushConfigError)?,
        );
        let key = SigningKey::from_slice(&bytes).map_err(|_| PushConfigError)?;
        let contact = Url::parse(&config.contact).map_err(|_| PushConfigError)?;
        if !matches!(contact.scheme(), "mailto" | "https") {
            return Err(PushConfigError);
        }
        Ok(Self {
            public: URL_SAFE_NO_PAD.encode(key.verifying_key().to_sec1_point(false)),
            key,
            contact: config.contact,
            services: config.services,
            http,
            tokens: Mutex::default(),
            places: Arc::new(Semaphore::new(NOTICES)),
        })
    }

    /// What a browser needs to make an address that only this service can use.
    pub fn public_key(&self) -> &str {
        &self.public
    }

    /// The address, if it is one of a push service.
    pub fn address(&self, text: &str) -> Option<Url> {
        let url = Url::parse(text)
            .ok()
            .filter(|_| text.len() <= ADDRESS_LENGTH)?;
        #[cfg(feature = "stand-ins")]
        if let PushServices::StandIn(origin) = &self.services {
            return (url.origin().ascii_serialization() == *origin).then_some(url);
        }
        let host = url.host_str()?;
        let known = HOSTS.iter().any(|known| match known.strip_prefix('.') {
            Some(_) => host.ends_with(known),
            None => host == *known,
        });
        let plain = url.scheme() == "https"
            && url.port().is_none()
            && url.username().is_empty()
            && url.password().is_none();
        (known && plain).then_some(url)
    }

    /// The token says who sends, to which push service, and until when it holds.
    fn authorization(&self, address: &Url, now: u64) -> String {
        let origin = address.origin().ascii_serialization();
        let mut tokens = self.tokens.lock().expect("the lock is never poisoned");
        if let Some((until, header)) = tokens.get(&origin)
            && now + TOKEN_TIME / 2 < *until
        {
            return header.clone();
        }
        let until = now + TOKEN_TIME;
        let part = |value| URL_SAFE_NO_PAD.encode(serde_json::Value::to_string(&value));
        let signed = format!(
            "{}.{}",
            part(json!({ "typ": "JWT", "alg": "ES256" })),
            part(json!({ "aud": origin, "exp": until, "sub": self.contact })),
        );
        let signature: Signature = self.key.sign(signed.as_bytes());
        let signature = URL_SAFE_NO_PAD.encode(signature.to_bytes());
        let header = format!("vapid t={signed}.{signature}, k={}", self.public);
        if tokens.len() >= TOKENS {
            tokens.clear();
        }
        tokens.insert(origin, (until, header.clone()));
        header
    }

    /// Sends the empty message, once.
    async fn send(&self, address: &str) -> Answer {
        // What is in the database may be from an earlier release, or from nobody we know.
        let Some(address) = self.address(address) else {
            return Answer::Gone;
        };
        let request = self
            .http
            .post(address.clone())
            .timeout(TIME)
            .header(header::AUTHORIZATION, self.authorization(&address, now()))
            .header(header::CONTENT_LENGTH, 0)
            .header("ttl", KEPT.as_secs())
            .header("urgency", "high")
            // A device that was off shows one, however many replies were ready.
            .header("topic", "ready");
        match request.send().await.map(|response| response.status()) {
            Ok(status) if status.is_success() => Answer::Sent,
            Ok(StatusCode::NOT_FOUND | StatusCode::GONE) => Answer::Gone,
            Ok(status) => Answer::Failed(Some(status)),
            Err(_) => Answer::Failed(None),
        }
    }
}

/// Tells the devices of this vault, unless somebody looks at Phala on one of them: that
/// one shows it by itself. A device in front hears of every change and asks for more at
/// once, which one that is gone never does, however alive its connection looks. `looks` is
/// how often such a device had asked before the change.
pub fn notify(app: &App, vault: Uuid, allowance: Arc<Allowance>, looks: u64) {
    let Some(push) = &app.push else { return };
    let Ok(place) = push.places.clone().try_acquire_owned() else {
        return tracing::warn!("too many notices at once");
    };
    let app = app.clone();
    tokio::spawn(async move {
        let _place = place;
        sleep(app.timing.notice_after).await;
        if allowance.looks() != looks {
            return;
        }
        let Some(push) = &app.push else { return };
        let Ok(devices) = store::push_addresses(&app.database.requests, vault).await else {
            return;
        };
        join_all(devices.iter().map(async |device: &PushAddress| {
            match push.send(&device.address).await {
                Answer::Sent => {}
                Answer::Gone => {
                    let (requests, address) = (&app.database.requests, &device.address);
                    let _ = store::forget_push(requests, vault, device.id, Some(address)).await;
                }
                // Not where to: an address belongs to one device.
                Answer::Failed(status) => {
                    let status = status.map(|status| status.as_u16());
                    tracing::warn!(status, "a notice could not be sent");
                }
            }
        }))
        .await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::{VerifyingKey, signature::Verifier};

    fn push(services: PushServices) -> Push {
        let config = PushConfig {
            key: URL_SAFE_NO_PAD.encode([7; 32]).into(),
            contact: "mailto:push@example.com".into(),
            services,
        };
        Push::new(config, Client::new()).unwrap()
    }

    #[test]
    fn only_addresses_of_push_services_are_taken() {
        let push = push(PushServices::Known);
        for address in [
            "https://fcm.googleapis.com/fcm/send/abc:def",
            "https://updates.push.services.mozilla.com/wpush/v2/gAAAA",
            "https://web.push.apple.com/QGuQ",
            "https://wns2-par02p.notify.windows.com/w/?token=BQ",
        ] {
            assert!(push.address(address).is_some(), "{address}");
        }
        for address in [
            "http://fcm.googleapis.com/fcm/send/abc",
            "https://fcm.googleapis.com:8443/fcm/send/abc",
            "https://a@fcm.googleapis.com/fcm/send/abc",
            "https://fcm.googleapis.com.example.com/",
            "https://evilpush.apple.com/",
            "https://notify.windows.com.example.com/",
            "https://127.0.0.1/",
            "https://example.com/?fcm.googleapis.com",
            "file:///etc/passwd",
            "",
        ] {
            assert!(push.address(address).is_none(), "{address}");
        }
        let long = format!("https://web.push.apple.com/{}", "a".repeat(ADDRESS_LENGTH));
        assert!(push.address(&long).is_none());
    }

    #[test]
    fn a_token_names_its_push_service_and_is_used_again() {
        let push = push(PushServices::Known);
        let address = push.address("https://web.push.apple.com/one").unwrap();
        let other = push.address("https://fcm.googleapis.com/one").unwrap();
        let first = push.authorization(&address, 1000);
        assert_eq!(first, push.authorization(&address, 1000 + 60 * 60));
        assert_ne!(first, push.authorization(&address, 1000 + 7 * 60 * 60));
        assert_ne!(first, push.authorization(&other, 1000));

        let (token, key) = first
            .strip_prefix("vapid t=")
            .and_then(|rest| rest.split_once(", k="))
            .unwrap();
        let (signed, signature) = token.rsplit_once('.').unwrap();
        let decode = |text: &str| URL_SAFE_NO_PAD.decode(text).unwrap();
        let claims: serde_json::Value =
            serde_json::from_slice(&decode(signed.split_once('.').unwrap().1)).unwrap();
        assert_eq!(
            claims,
            json!({ "aud": "https://web.push.apple.com", "exp": 1000 + TOKEN_TIME, "sub": "mailto:push@example.com" })
        );
        // As a push service checks it, with the key that the browser was given.
        assert_eq!(key, push.public_key());
        let key = VerifyingKey::from_sec1_bytes(&decode(key)).unwrap();
        let signature = Signature::from_slice(&decode(signature)).unwrap();
        key.verify(signed.as_bytes(), &signature).unwrap();
    }

    #[test]
    fn settings_that_cannot_work_are_refused() {
        for (key, contact) in [
            ("", "mailto:a@example.com"),
            ("AAAA", "mailto:a@example.com"),
            (&URL_SAFE_NO_PAD.encode([7; 32]), "a@example.com"),
        ] {
            let config = PushConfig {
                key: key.to_owned().into(),
                contact: contact.into(),
                services: PushServices::Known,
            };
            assert!(Push::new(config, Client::new()).is_err(), "{key} {contact}");
        }
    }
}
