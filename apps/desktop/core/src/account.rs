//! Account links and the login presentation that cross IPC. Authorization
//! itself stays in the backend's `account_login`.

pub use account_types::{subscription_reset_at, LoginPresentation};

use crate::{
    contracts::ServiceProvider,
    text::{Message, Text},
};

/// Approved remote image origins for account avatars in the web UI.
pub const IMAGE_SOURCES: [&str; 3] = [
    "https://img.clerk.com",
    "https://images.clerk.dev",
    "https://clerk.redpill.ai",
];

/// The deep link that brings the desktop app forward after browser sign-in.
pub const ACCOUNT_RETURN_URL: &str = concat!(crate::app_identifier!(), "://oauth/return");

pub fn account_return_url() -> String {
    ACCOUNT_RETURN_URL.to_string()
}

pub fn top_up_url(provider: &ServiceProvider, scope_slug: Option<&str>) -> Result<String, Message> {
    let slug = validated_scope_slug(scope_slug)?;
    let (base, page) = match provider {
        ServiceProvider::Phala => ("https://cloud.phala.com", "billing"),
        ServiceProvider::Redpill => ("https://redpill.ai/orgs", "credits"),
        ServiceProvider::Custom => {
            return Err("Billing is only available for Phala and RedPill".into())
        }
    };
    Ok(crate::endpoint(base, &[slug, page])?.into())
}

/// Where a provider's API keys are managed.
pub const fn api_key_page(provider: ServiceProvider) -> Option<&'static str> {
    match provider {
        ServiceProvider::Phala => Some("https://cloud.phala.com/dashboard"),
        ServiceProvider::Redpill => Some("https://www.redpill.ai/dashboard"),
        ServiceProvider::Custom => None,
    }
}

pub fn organization_url(organization_slug: Option<&str>) -> Result<String, Message> {
    let slug = validated_scope_slug(organization_slug)?;
    Ok(crate::endpoint("https://redpill.ai/orgs", &[slug])?.into())
}

fn validated_scope_slug(slug: Option<&str>) -> Result<&str, Text> {
    slug.filter(|slug| {
        !slug.is_empty()
            && slug.len() <= 255
            && slug.split('-').all(|part| {
                !part.is_empty()
                    && part
                        .bytes()
                        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
            })
    })
    .ok_or(Text::AccountBillingUnknown)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn billing_links_name_only_one_organization() {
        let top_up = |provider| top_up_url(&provider, Some("research-team")).unwrap();
        assert_eq!(
            top_up(ServiceProvider::Phala),
            "https://cloud.phala.com/research-team/billing"
        );
        assert_eq!(
            top_up(ServiceProvider::Redpill),
            "https://redpill.ai/orgs/research-team/credits"
        );
        assert_eq!(
            organization_url(Some("research-team")).unwrap(),
            "https://redpill.ai/orgs/research-team"
        );
        for id in [
            None,
            Some(""),
            Some("org_"),
            Some("org_../other"),
            Some("org_test?other"),
        ] {
            assert!(top_up_url(&ServiceProvider::Redpill, id).is_err());
            assert!(top_up_url(&ServiceProvider::Phala, id).is_err());
            assert!(organization_url(id).is_err());
        }
    }
}
