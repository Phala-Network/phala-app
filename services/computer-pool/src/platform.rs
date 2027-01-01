//! The part of Phala Cloud's API that this program uses.

use std::time::Duration;

use reqwest::{Client, Method, RequestBuilder, StatusCode, header};
use serde::Deserialize;
use serde_json::json;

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

#[derive(Debug, thiserror::Error)]
pub enum Failure {
    #[error("the platform refused: {0} {1}")]
    Refused(StatusCode, String),
    /// What was asked may have happened.
    #[error("the platform failed: {0}")]
    Unknown(String),
}

impl From<reqwest::Error> for Failure {
    fn from(error: reqwest::Error) -> Self {
        // Its text could repeat the address, which holds no secret.
        Self::Unknown(error.to_string())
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
    pub fn host(&self) -> Option<String> {
        let (instance, domain) = (
            self.instance_id.as_ref()?,
            self.gateway.base_domain.as_ref()?,
        );
        Some(format!("{instance}-8443s.{domain}"))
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

    /// One machine by its UUID. None only if the platform says that there is none.
    pub async fn find(&self, uuid: &str) -> Result<Option<Machine>, Failure> {
        match answered(self.request(Method::GET, &format!("/cvms/{uuid}"))).await {
            Ok(response) => Ok(Some(response.json().await?)),
            Err(Failure::Refused(StatusCode::NOT_FOUND, why)) if why.contains(NO_MACHINE) => {
                Ok(None)
            }
            Err(failure) => Err(failure),
        }
    }

    /// Makes one more machine of the app, like those it has.
    pub async fn make(&self, name: &str, release: &str) -> Result<(), Failure> {
        let request = self.request(Method::POST, &format!("/apps/{}/instances", self.app));
        let wish = json!({ "name": name, "compose_hash": release });
        answered(request.json(&wish)).await?;
        Ok(())
    }

    /// Deletes a machine and its disk. The platform may take a while.
    pub async fn delete(&self, id: &str) -> Result<(), Failure> {
        match answered(self.request(Method::DELETE, &format!("/cvms/{id}"))).await {
            Err(Failure::Refused(StatusCode::NOT_FOUND, _)) | Ok(_) => Ok(()),
            Err(failure) => Err(failure),
        }
    }
}

async fn answered(request: RequestBuilder) -> Result<reqwest::Response, Failure> {
    let response = request.send().await?;
    match response.status() {
        status if status.is_success() => Ok(response),
        status => {
            let mut text = response.text().await.unwrap_or_default();
            text.truncate(text.floor_char_boundary(300));
            // It broke off somewhere, or somebody on the way gave up.
            if status.is_server_error() {
                return Err(Failure::Unknown(format!("{status} {text}")));
            }
            Err(Failure::Refused(status, text))
        }
    }
}
