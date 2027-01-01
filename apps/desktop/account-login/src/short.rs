//! Chat's two token issuers. Credentials stay opaque, and errors carry no response text.
use super::*;
use std::sync::{Mutex, PoisonError};

pub const APP: &str = "private-ai-proxy";

pub fn enabled(issuer: &str) -> bool {
    if cfg!(any(target_os = "ios", target_os = "android")) {
        return false;
    }
    #[cfg(feature = "test-support")]
    if match issuer {
        "phala" => test_support::PHALA.get().is_some(),
        "redpill" => test_support::REDPILL_KEY.get().is_some(),
        _ => false,
    } {
        return true;
    }
    match issuer {
        "phala" => option_env!("CHAT_PHALA_SHORT_TOKENS") == Some("1"),
        "redpill" => option_env!("CHAT_REDPILL_SHORT_TOKENS") == Some("1"),
        _ => false,
    }
}

/// Cloud's short bearer opens the plan and workspace only.
pub async fn balance(
    provider: &ServiceProvider,
    access: &str,
) -> Result<Option<AccountBalance>, Error> {
    let (status, data) = billing::balance_request(provider, access).await?;
    billing::parse_account_balance(provider, status, &data)
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Pair {
    pub access: String,
    pub refresh: String,
    pub start: SystemTime,
    pub life: u64,
}

impl Pair {
    pub(super) fn read(data: &Value, start: SystemTime) -> Result<Self, Error> {
        if !string(data, "token_type")?.eq_ignore_ascii_case("bearer") {
            return Err("Invalid token response".into());
        }
        Ok(Self {
            access: string(data, "access_token")?,
            refresh: string(data, "refresh_token")?,
            start,
            life: seconds(data, "expires_in", 3600)?,
        })
    }

    pub fn live(&self) -> bool {
        self.start
            .elapsed()
            .is_ok_and(|age| age < Duration::from_secs(self.life))
    }

    pub fn ready(&self) -> bool {
        // In the last half hour no renewal can extend the session.
        let life = Duration::from_secs(self.life);
        self.start.elapsed().is_ok_and(|age| {
            age < life && (self.life <= 31 * 60 || life - age >= Duration::from_secs(31 * 60))
        })
    }
}

#[derive(Debug, PartialEq)]
pub enum Failure {
    Legacy,
    Network,
    Ended,
    Stale,
    Disabled,
    Later(u64),
}

/// Until when to ask nothing, and for how long that is, in milliseconds.
pub type Pause = (u64, u64);

fn millis() -> u64 {
    let now = SystemTime::now().duration_since(std::time::UNIX_EPOCH);
    now.unwrap_or_default().as_millis() as u64
}

/// Grows with each failure, up to a minute. The issuer can ask for a longer one.
pub fn pause_after(error: &Failure, before: Option<Pause>) -> Pause {
    let asked = if let Failure::Later(seconds) = error {
        seconds.saturating_mul(1000)
    } else {
        0
    };
    let delay = before
        .map_or(1000, |(_, delay)| delay.saturating_mul(2).min(60_000))
        .max(asked);
    (millis().saturating_add(delay), delay)
}

/// What is left is longer than the pause itself only if the clock was set back.
pub fn lasts((until, delay): Pause) -> bool {
    (1..=delay).contains(&until.saturating_sub(millis()))
}

pub enum Issuer<'a> {
    Phala(&'a str),
    RedPill(&'a str),
}

impl Issuer<'static> {
    pub fn of(name: &str) -> Option<Self> {
        match name {
            "phala" => Some(Self::Phala(phala_at().0)),
            "redpill" => {
                #[cfg(feature = "test-support")]
                if let Some(base) = test_support::REDPILL_KEY.get() {
                    return Some(Self::RedPill(base));
                }
                Some(Self::RedPill(KEY_URL))
            }
            _ => None,
        }
    }
}

impl Issuer<'_> {
    async fn request(
        &self,
        request: reqwest::RequestBuilder,
        expected: u16,
    ) -> Result<Value, Failure> {
        let (status, headers, body) = receive(request).await.map_err(|_| Failure::Network)?;
        let data = refusal(body);
        if status.as_u16() == expected {
            return Ok(data);
        }
        let cloud = matches!(self, Self::Phala(_));
        let code = if cloud {
            &data["error"]
        } else {
            &data["detail"]["error"]
        };
        Err(match (cloud, status.as_u16(), code.as_str()) {
            (true, 400, Some("unsupported_grant_type")) | (false, 404, Some("not_available")) => {
                Failure::Legacy
            }
            (true, 400, Some("invalid_grant")) | (false, 401, Some("sign_in_required")) => {
                Failure::Ended
            }
            (false, 401, Some("device_unavailable")) => Failure::Stale,
            (_, 403, Some("device_disabled")) => Failure::Disabled,
            _ => Failure::Later(phala::retry_after(&headers).as_secs()),
        })
    }

    pub async fn exchange(&self, key: &str) -> Result<Pair, Failure> {
        static PHALA: Mutex<Option<Pause>> = Mutex::new(None);
        static REDPILL: Mutex<Option<Pause>> = Mutex::new(None);
        let pause = || {
            let pause = match self {
                Self::Phala(_) => &PHALA,
                Self::RedPill(_) => &REDPILL,
            };
            pause.lock().unwrap_or_else(PoisonError::into_inner)
        };
        let before = *pause();
        if before.is_some_and(lasts) {
            return Err(Failure::Legacy);
        }
        let http = client().map_err(|_| Failure::Later(0))?;
        let request = match self {
            Self::Phala(base) => http.post(format!("{base}/oauth/token")).form(&[
                (
                    "grant_type",
                    "urn:ietf:params:oauth:grant-type:token-exchange",
                ),
                (
                    "subject_token_type",
                    "urn:ietf:params:oauth:token-type:access_token",
                ),
                ("subject_token", key),
                ("client_id", APP),
            ]),
            Self::RedPill(key_url) => http.post(format!("{key_url}/exchange")).bearer_auth(key),
        };
        let start = SystemTime::now();
        let result = self
            .request(request, 200)
            .await
            .and_then(|data| Pair::read(&data, start).map_err(|_| Failure::Later(0)));
        *pause() = match (self, &result) {
            (_, Ok(_)) => None,
            // Cloud asks us to wait until the next launch if the grant itself is disabled.
            (Self::Phala(_), Err(Failure::Legacy)) => Some((u64::MAX, u64::MAX)),
            (_, Err(error)) => Some(pause_after(error, before)),
        };
        result
    }

    pub async fn renew(&self, refresh: &str) -> Result<Pair, Failure> {
        let http = client().map_err(|_| Failure::Later(0))?;
        let request = match self {
            Self::Phala(base) => http.post(format!("{base}/oauth/token")).form(&[
                ("grant_type", "refresh_token"),
                ("refresh_token", refresh),
                ("client_id", APP),
            ]),
            Self::RedPill(key_url) => http
                .post(format!("{key_url}/refresh"))
                .json(&json!({"refresh_token": refresh})),
        };
        let start = SystemTime::now();
        Pair::read(&self.request(request, 200).await?, start).map_err(|_| Failure::Later(0))
    }

    pub async fn prove(&self, pair: &Pair) -> Result<Pair, Failure> {
        let Self::RedPill(key_url) = self else {
            return self.renew(&pair.refresh).await;
        };
        let request = client()
            .map_err(|_| Failure::Later(0))?
            .post(format!("{key_url}/activate"))
            .bearer_auth(&pair.access);
        self.request(request, 204).await?;
        Ok(pair.clone())
    }

    pub async fn revoke(&self, refresh: &str) -> bool {
        let Ok(http) = client() else { return false };
        let request = match self {
            Self::Phala(base) => http
                .post(format!("{base}/oauth/revoke"))
                .form(&[("token", refresh)]),
            Self::RedPill(key_url) => http.delete(*key_url).bearer_auth(refresh),
        };
        self.request(
            request.timeout(Duration::from_secs(5)),
            if matches!(self, Self::Phala(_)) {
                200
            } else {
                204
            },
        )
        .await
        .is_ok()
    }
}
