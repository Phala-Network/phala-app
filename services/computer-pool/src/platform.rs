//! The part of Phala Cloud's API that this program uses.

use std::time::Duration;

use reqwest::{Client, Method, RequestBuilder, StatusCode, header};
use serde::Deserialize;
use serde_json::{Value, json};

pub const API: &str = "https://cloud-api.phala.com/api/v1";
const VERSION: &str = "2026-06-23";
/// Its code for a machine that there is not. Another 404 may mean a wrong path.
const NO_MACHINE: &str = "ERR-03-001";
/// A machine is made while this request waits.
const TIME: Duration = Duration::from_secs(120);

pub struct Platform {
    http: Client,
    root: String,
    app: String,
}

/// One machine of the app, as the platform lists it.
#[derive(Clone, Debug, Deserialize)]
pub struct Machine {
    /// The platform's own. One that failed before it reached its host has nothing else.
    pub id: String,
    pub name: String,
    pub app_id: Option<String>,
    pub vm_uuid: Option<String>,
    /// Known once it has started.
    pub instance_id: Option<String>,
    pub status: String,
    pub compose_hash: Option<String>,
    pub gateway: Gateway,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Gateway {
    pub base_domain: Option<String>,
}

/// What it says in words could repeat what it was sent, so only its code is kept.
#[derive(Debug, thiserror::Error)]
pub enum Failure {
    #[error("the platform refused: {0} {code}", code = .1.as_deref().unwrap_or("without a code"))]
    Refused(StatusCode, Option<String>),
    /// What was asked may have happened.
    #[error("the platform failed: {0}")]
    Unknown(String),
}

impl From<reqwest::Error> for Failure {
    fn from(error: reqwest::Error) -> Self {
        Self::Unknown(match error.is_timeout() {
            true => "no answer in time".into(),
            false => error.without_url().to_string(),
        })
    }
}

impl Machine {
    pub fn is_off(&self) -> bool {
        ["stopped", "exited"].contains(&self.status.as_str())
    }

    /// Whether it is off, or never came to be.
    pub fn is_over(&self) -> bool {
        self.is_off() || self.status == "error"
    }

    /// Whether the platform deletes it already.
    pub fn is_leaving(&self) -> bool {
        self.status == "deleting"
    }

    /// Where it alone is reached, and its own TLS ends.
    pub fn address(&self, port: u16) -> Option<String> {
        let (instance, domain) = (
            self.instance_id.as_ref()?,
            self.gateway.base_domain.as_ref()?,
        );
        Some(format!("{instance}-8443s.{domain}:{port}"))
    }
}

impl Platform {
    pub fn new(root: &str, key: &str, app: &str) -> Result<Self, Box<dyn std::error::Error>> {
        let mut key = header::HeaderValue::from_str(key).map_err(|_| "the API key is none")?;
        key.set_sensitive(true);
        let headers = [
            (header::HeaderName::from_static("x-api-key"), key),
            (
                header::HeaderName::from_static("x-phala-version"),
                header::HeaderValue::from_static(VERSION),
            ),
        ];
        let http = Client::builder()
            .default_headers(headers.into_iter().collect())
            .redirect(reqwest::redirect::Policy::none())
            .timeout(TIME)
            .build()?;
        Ok(Self {
            http,
            root: root.to_owned(),
            app: app.to_owned(),
        })
    }

    fn request(&self, method: Method, path: &str) -> RequestBuilder {
        self.http.request(method, format!("{}{path}", self.root))
    }

    pub async fn list(&self) -> Result<Vec<Machine>, Failure> {
        let request = self.request(Method::GET, &format!("/apps/{}/cvms", self.app));
        Ok(answered(request).await?.json().await?)
    }

    /// One machine by its UUID or `id`. None only if the platform says that there is none.
    pub async fn find(&self, id: &str) -> Result<Option<Machine>, Failure> {
        match answered(self.request(Method::GET, &format!("/cvms/{id}"))).await {
            Ok(response) => Ok(Some(response.json().await?)),
            Err(failure) if failure.is_no_machine() => Ok(None),
            Err(failure) => Err(failure),
        }
    }

    /// Makes one more machine of the app, like those it has. Returns its UUID, if the
    /// answer has it.
    pub async fn make(&self, name: &str, release: &str) -> Result<Option<String>, Failure> {
        #[derive(Deserialize)]
        struct Made {
            vm_uuid: Option<String>,
        }
        let request = self.request(Method::POST, &format!("/apps/{}/instances", self.app));
        let wish = json!({ "name": name, "compose_hash": release });
        let made: Made = answered(request.json(&wish)).await?.json().await?;
        Ok(made.vm_uuid)
    }

    /// Asks for the deletion of a machine and its disk, by its UUID or `id`. The platform
    /// may take a while. If it is at it already, this changes nothing; if it gave up, it
    /// begins again.
    pub async fn delete(&self, id: &str) -> Result<(), Failure> {
        match answered(self.request(Method::DELETE, &format!("/cvms/{id}"))).await {
            Err(failure) if !failure.is_no_machine() => Err(failure),
            _ => Ok(()),
        }
    }
}

impl Failure {
    fn is_no_machine(&self) -> bool {
        matches!(self, Self::Refused(StatusCode::NOT_FOUND, Some(code)) if code == NO_MACHINE)
    }
}

async fn answered(request: RequestBuilder) -> Result<reqwest::Response, Failure> {
    let response = request.send().await?;
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    // It broke off somewhere, or somebody on the way gave up.
    if status.is_server_error() || status == StatusCode::REQUEST_TIMEOUT {
        return Err(Failure::Unknown(status.to_string()));
    }
    let answer: Value = response.json().await.unwrap_or_default();
    // It uses both forms.
    let code = answer["detail"]["error_code"].as_str();
    let code = code.or(answer["error_code"].as_str());
    let code = code.filter(|code| is_code(code)).map(str::to_owned);
    Err(Failure::Refused(status, code))
}

/// Whether it has the form of the platform's codes, `ERR-01-004`.
fn is_code(text: &str) -> bool {
    let is_number = |part: &str| part.len() <= 4 && part.bytes().all(|byte| byte.is_ascii_digit());
    let mut parts = text.split('-');
    parts.next() == Some("ERR") && text.split('-').count() == 3 && parts.all(is_number)
}
