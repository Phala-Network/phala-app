//! Product identity; see "Branding" in apps/desktop/README.md.

use serde::{Deserialize, Serialize};

use crate::contracts::ServiceProvider;

#[cfg(not(feature = "trial"))]
mod identity;
#[cfg(feature = "trial")]
#[path = "brand/trial.rs"]
mod identity;
pub use identity::*;

/// The internal trial of Chat, an app of its own beside the released one. See
/// "Chat trial" in docs/distribution.md.
pub const TRIAL: bool = cfg!(feature = "trial");

/// `bundle.publisher` in src-tauri/tauri.conf.json.
pub const ORGANIZATION_NAME: &str = "Dstack TEE";
/// Shown under the name. The renderer receives it as a generated constant.
pub const TAGLINE: &str = "Private AI";
pub const SERVICE_NAME: &str = ServiceProvider::DEFAULT.label();
pub const SERVICE_DEFAULT_URL: &str = match ServiceProvider::DEFAULT.preset_url() {
    Some(url) => url,
    None => panic!("the default provider has a preset URL"),
};

/// A project resource Settings, the Help menu and the tray link to. The
/// renderer receives the URLs as generated constants.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub enum AboutLink {
    Documentation,
    Github,
    Aci,
}

impl AboutLink {
    pub const ALL: [Self; 3] = [Self::Documentation, Self::Github, Self::Aci];

    pub const fn url(self) -> &'static str {
        match self {
            Self::Documentation => {
                "https://github.com/Dstack-TEE/private-ai-gateway/blob/main/docs/quickstart.md"
            }
            Self::Github => "https://github.com/Dstack-TEE/private-ai-gateway",
            Self::Aci => "https://github.com/Dstack-TEE/private-ai-gateway/blob/main/docs/attested-confidential-inference.md",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(not(feature = "trial"))]
    #[test]
    fn identity_matches_the_shell_and_installer() {
        let shell: serde_json::Value =
            serde_json::from_str(include_str!("../../nsh.json")).expect("nsh.json is valid JSON");
        assert_eq!(shell["name"], PRODUCT_NAME);
        assert_eq!(shell["window"]["title"], PRODUCT_NAME);
        assert_eq!(shell["id"], APP_IDENTIFIER);
        let schemes = serde_json::json!([APP_IDENTIFIER, DATA_IDENTIFIER]);
        assert_eq!(shell["schemes"], schemes);

        let config: serde_json::Value =
            serde_json::from_str(include_str!("../../src-tauri/tauri.conf.json"))
                .expect("tauri.conf.json is valid JSON");
        assert_eq!(config["productName"], INSTALL_NAME);
        assert_eq!(config["identifier"], APP_IDENTIFIER);
        assert_eq!(
            config["plugins"]["deep-link"]["desktop"]["schemes"],
            schemes
        );
        assert_eq!(config["bundle"]["publisher"], ORGANIZATION_NAME);

        // The App Store app keeps its bundle identifier until its own move.
        let store: serde_json::Value =
            serde_json::from_str(include_str!("../../src-tauri/tauri.appstore.conf.json"))
                .expect("tauri.appstore.conf.json is valid JSON");
        assert_eq!(store["identifier"], DATA_IDENTIFIER);

        // A Windows checkout ends the lines with CRLF.
        let define = format!("!define DATA_IDENTIFIER \"{DATA_IDENTIFIER}\"");
        assert!(include_str!("../../src-tauri/installer/windows.nsh")
            .lines()
            .any(|line| line == define));
    }

    /// `cargo test -p private-ai-proxy-core --features trial --lib brand`
    #[cfg(feature = "trial")]
    #[test]
    fn the_trial_shares_nothing_with_the_released_app() {
        let released = include_str!("brand/identity.rs");
        for name in [PRODUCT_NAME, APP_IDENTIFIER, CONFIG_DIR_NAME] {
            assert!(!released.contains(&format!("\"{name}\"")), "{name}");
        }
        for port in [LOCAL_API_PORT, WEB_UI_PORT] {
            assert!(!released.contains(&port.to_string()), "{port}");
        }

        let config: serde_json::Value =
            serde_json::from_str(include_str!("../../src-tauri/tauri.trial.conf.json"))
                .expect("tauri.trial.conf.json is valid JSON");
        assert_eq!(config["productName"], PRODUCT_NAME);
        assert_eq!(config["mainBinaryName"], CONFIG_DIR_NAME);
        assert_eq!(config["identifier"], APP_IDENTIFIER);
        assert_eq!(
            config["plugins"]["deep-link"]["desktop"]["schemes"],
            serde_json::json!([APP_IDENTIFIER])
        );
        let hooks = include_str!("../../src-tauri/installer/windows-trial.nsh");
        for define in [
            format!("!define PAP_DISPLAY_NAME \"{PRODUCT_NAME}\""),
            format!("!define DATA_IDENTIFIER \"{DATA_IDENTIFIER}\""),
        ] {
            assert!(hooks.lines().any(|line| line == define), "{define}");
        }
    }
}
