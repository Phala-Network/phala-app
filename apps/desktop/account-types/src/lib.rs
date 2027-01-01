//! What the apps and their services say about accounts of Phala and RedPill, and the few
//! checks they share. Every app may use it, so nothing of the desktop's proxy belongs here.

use serde::{Deserialize, Serialize};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum ServiceProvider {
    Phala,
    Redpill,
    Custom,
}

impl ServiceProvider {
    pub const ALL: [Self; 3] = [Self::Phala, Self::Redpill, Self::Custom];
    /// The provider a new profile and a fresh installation start with.
    pub const DEFAULT: Self = Self::Redpill;

    pub const fn label(self) -> &'static str {
        match self {
            Self::Phala => "Phala",
            Self::Redpill => "RedPill",
            Self::Custom => "Custom",
        }
    }

    /// The chat service's name for who gave a key.
    pub const fn issuer(self) -> Option<&'static str> {
        match self {
            Self::Phala => Some("phala"),
            Self::Redpill => Some("redpill"),
            Self::Custom => None,
        }
    }

    pub fn of_issuer(issuer: &str) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|one| one.issuer() == Some(issuer))
    }

    pub const fn preset_url(self) -> Option<&'static str> {
        match self {
            Self::Phala => Some("https://rapid.inference.phala.com"),
            Self::Redpill => Some("https://rapid.api.redpill.ai"),
            Self::Custom => None,
        }
    }

    pub const fn key_label(self) -> &'static str {
        match self {
            Self::Phala => "Phala API key",
            Self::Redpill => "RedPill API key",
            Self::Custom => "API key",
        }
    }

    /// Whether a profile can sign in with an account instead of an API key.
    pub const fn account_login(self) -> bool {
        !matches!(self, Self::Custom)
    }

    /// Whether an account signs in to one of its workspaces.
    pub const fn workspaces(self) -> bool {
        matches!(self, Self::Redpill)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AccountScope {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub organization_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub organization_slug: Option<String>,
    pub organization: Option<String>,
    pub workspace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_slug: Option<String>,
    pub workspace_id: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AccountWorkspace {
    pub id: i64,
    pub name: String,
    pub is_default: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AccountLoginDetails {
    pub auth: ProfileAuth,
    pub workspaces: Vec<AccountWorkspace>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum AccountFunding {
    Credits,
    Subscription,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AccountBalance {
    pub balance_usd: Option<String>,
    pub can_top_up: bool,
    pub organization_id: Option<String>,
    pub granted_usd: Option<String>,
    pub scope: AccountScope,
    pub used_percent: Option<u8>,
    pub resets_at: Option<String>,
    pub plan_name: Option<String>,
    /// Whether the plan has lapsed; absent when the account does not report it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subscription_inactive: Option<bool>,
    /// The key's billing method as the account reports it; `None` when unknown.
    #[serde(default)]
    pub funding: Option<AccountFunding>,
    /// Whether the subscription key bills the balance beyond the plan, when reported.
    #[serde(default)]
    pub overflow_to_credits: Option<bool>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(ts_rs::TS, schemars::JsonSchema))]
pub struct AccountImages {
    pub user: Option<String>,
    pub organization: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(ts_rs::TS))]
#[serde(tag = "kind")]
pub enum ProfileAuth {
    #[default]
    #[serde(rename = "apiKey")]
    ApiKey,
    #[serde(rename = "oauth")]
    OAuth {
        #[serde(rename = "accountId")]
        account_id: String,
        #[serde(
            rename = "accountName",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        #[cfg_attr(feature = "schema", ts(optional))]
        account_name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "schema", ts(optional))]
        images: Option<AccountImages>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "schema", ts(optional))]
        scope: Option<Box<AccountScope>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "schema", ts(optional))]
        funding: Option<AccountFunding>,
        /// Whether a subscription key bills the account balance beyond the plan.
        #[serde(
            rename = "overflowToCredits",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        #[cfg_attr(feature = "schema", ts(optional))]
        overflow_to_credits: Option<bool>,
    },
}

impl ProfileAuth {
    pub fn is_api_key(&self) -> bool {
        matches!(self, Self::ApiKey)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[cfg_attr(feature = "schema", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ConfidentialProfileInput {
    pub id: String,
    pub name: String,
    pub provider: ServiceProvider,
    pub remote_url: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LoginPresentation {
    pub id: String,
    pub url: String,
    pub user_code: Option<String>,
}

/// Accept the API's RFC 3339 UTC reset time, retaining its wire representation.
pub fn subscription_reset_at(value: &str) -> Option<&str> {
    (OffsetDateTime::parse(value, &Rfc3339)
        .ok()?
        .offset()
        .is_utc())
    .then_some(value)
}

/// The longest key of a provider.
const MAX_KEY_LEN: usize = 512;

/// Whether `key` can be one: a single line without spaces, of bounded length.
pub fn is_api_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= MAX_KEY_LEN && !key.chars().any(char::is_whitespace)
}

/// `base` with `segments` appended to its path, each percent-encoded as one
/// segment. `url` drops `.` and `..` segments, so they are refused.
pub fn endpoint(base: &str, segments: &[&str]) -> Result<url::Url, String> {
    let mut url =
        url::Url::parse(base).map_err(|error| format!("invalid URL {base:?}: {error}"))?;
    if let Some(segment) = segments
        .iter()
        .find(|segment| matches!(**segment, "" | "." | ".."))
    {
        return Err(format!("{segment:?} is not a URL path segment"));
    }
    url.path_segments_mut()
        .map_err(|()| format!("URL {base:?} cannot have a path"))?
        .pop_if_empty()
        .extend(segments);
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoint_segments_cannot_leave_their_path() {
        assert_eq!(
            endpoint("https://gateway.example/base/", &["v1", "a/b?c"])
                .unwrap()
                .as_str(),
            "https://gateway.example/base/v1/a%2Fb%3Fc"
        );
        assert_eq!(
            endpoint("http://[::1]:4190", &["v1"]).unwrap().as_str(),
            "http://[::1]:4190/v1"
        );
        for segment in ["", ".", ".."] {
            assert!(endpoint("https://gateway.example", &["v1", segment]).is_err());
        }
        assert!(endpoint("not a url", &["v1"]).is_err());
        assert!(endpoint("mailto:someone@example.com", &["v1"]).is_err());
    }
}
