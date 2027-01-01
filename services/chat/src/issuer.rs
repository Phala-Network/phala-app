//! Who a credential belongs to. Only its issuer can say; the answer is kept for
//! five minutes under the credential's hash, and the credential not at all.

use std::sync::Arc;
use std::time::Duration;

use moka::future::Cache;
use reqwest::{StatusCode, Url};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::sync::Semaphore;
use tokio::time::timeout;

use crate::error::{ErrorKind, Result};
use crate::gateway::read;

const CACHE_TIME: Duration = Duration::from_secs(300);
const ANSWER_LIMIT: usize = 64 * 1024;
const CACHE_SIZE: u64 = 100_000;
/// Anybody may show a credential that nobody knows.
const ASKED_AT_ONCE: usize = 64;
const ASK_TIME: Duration = Duration::from_secs(10);

/// Every issuer, and where it says who a credential belongs to.
pub const ISSUERS: [(IssuerKind, &str); 2] = [
    (
        IssuerKind::Phala,
        "https://cloud-api.phala.com/api/v1/private_ai/self",
    ),
    (
        IssuerKind::Redpill,
        "https://service.redpill.ai/api/oauth/account",
    ),
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IssuerKind {
    Phala,
    Redpill,
}

impl IssuerKind {
    pub fn name(self) -> &'static str {
        match self {
            Self::Phala => "phala",
            Self::Redpill => "redpill",
        }
    }
}

pub struct Issuer {
    kind: IssuerKind,
    identity: Url,
    http: reqwest::Client,
    subjects: Cache<[u8; 32], Arc<str>>,
    asking: Semaphore,
}

#[derive(Deserialize)]
struct RedpillAccount {
    user_id: Option<String>,
}

#[derive(Deserialize)]
struct PhalaSelf {
    user: PhalaUser,
    client_id: Option<String>,
}

#[derive(Deserialize)]
struct PhalaUser {
    /// The other names an answer holds can change or pass to somebody else.
    id: Option<String>,
}

impl Issuer {
    pub fn new(kind: IssuerKind, identity: Url, http: reqwest::Client) -> Self {
        Self {
            kind,
            identity,
            http,
            subjects: Cache::builder()
                .time_to_live(CACHE_TIME)
                .max_capacity(CACHE_SIZE)
                .build(),
            asking: Semaphore::new(ASKED_AT_ONCE),
        }
    }

    pub fn name(&self) -> &'static str {
        self.kind.name()
    }

    /// The stable user id behind a credential. Requests that come at once ask once.
    pub async fn subject(&self, credential: &str) -> Result<Arc<str>> {
        let key = Sha256::digest(credential).into();
        self.subjects
            .try_get_with(key, self.ask(credential))
            .await
            .map_err(|kind| (*kind).into())
    }

    async fn ask(&self, credential: &str) -> Result<Arc<str>, ErrorKind> {
        let _place = timeout(ASK_TIME, self.asking.acquire())
            .await
            .map_err(|_| ErrorKind::Service)?;
        let response = self
            .http
            .get(self.identity.clone())
            .bearer_auth(credential)
            .timeout(ASK_TIME)
            .send()
            .await
            .map_err(|_| ErrorKind::Service)?;
        match response.status() {
            StatusCode::OK => {}
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
                return Err(ErrorKind::Unauthorized);
            }
            StatusCode::TOO_MANY_REQUESTS => return Err(ErrorKind::RateLimit),
            _ => return Err(ErrorKind::Service),
        }
        let answer = read(response, ANSWER_LIMIT).await?;
        let mut made_by_hand = false;
        let subject = match self.kind {
            IssuerKind::Redpill => {
                let account: RedpillAccount =
                    serde_json::from_slice(&answer).map_err(|_| ErrorKind::Service)?;
                account.user_id
            }
            IssuerKind::Phala => {
                let answer: PhalaSelf =
                    serde_json::from_slice(&answer).map_err(|_| ErrorKind::Service)?;
                made_by_hand = answer.client_id.is_none();
                answer.user.id
            }
        };
        let Some(subject) = subject.filter(|subject| !subject.is_empty()) else {
            tracing::error!(issuer = self.name(), "an answer without a stable user id");
            return Err(ErrorKind::AccountUnsupported);
        };
        // A key made by hand may be shared, and would open its maker's chats.
        // This guards against mistakes only: a client names itself.
        if made_by_hand {
            return Err(ErrorKind::Forbidden);
        }
        Ok(subject.into())
    }
}
