//! Product identity; see "Branding" in apps/desktop/README.md.

use serde::{Deserialize, Serialize};

use crate::contracts::ServiceProvider;

/// [`PRODUCT_NAME`] as a literal, for `concat!`.
#[macro_export]
macro_rules! product_name {
    () => {
        "Phala"
    };
}
/// The name people see. `name` and `window.title` in nsh.json, `productName` in
/// src-tauri/tauri.macos.conf.json and `PAP_DISPLAY_NAME` in
/// src-tauri/installer/windows.nsh.
pub const PRODUCT_NAME: &str = product_name!();
/// `productName` in src-tauri/tauri.conf.json. It keys the installed app: the
/// Windows install directory, uninstall and startup entries, the Linux packages
/// and the WinGet identifier. It also named the macOS app before `Phala.app`. Changing it would install a second copy. Connected
/// agents also store it as the provider name.
pub const INSTALL_NAME: &str = "Private AI Proxy";
/// `bundle.publisher` in src-tauri/tauri.conf.json.
pub const ORGANIZATION_NAME: &str = "Dstack TEE";
/// Shown under the name. The renderer receives it as a generated constant.
pub const TAGLINE: &str = "Private AI";
pub const SERVICE_NAME: &str = ServiceProvider::DEFAULT.label();
pub const SERVICE_DEFAULT_URL: &str = match ServiceProvider::DEFAULT.preset_url() {
    Some(url) => url,
    None => panic!("the default provider has a preset URL"),
};
/// [`APP_IDENTIFIER`] as a literal, for `concat!`.
#[macro_export]
macro_rules! app_identifier {
    () => {
        "com.phala.app"
    };
}
/// `id` in nsh.json and `identifier` in src-tauri/tauri.conf.json: the macOS
/// bundle identifier, the Windows AppUserModelID and the Linux desktop entry. The
/// Mac App Store build overrides it in src-tauri/tauri.appstore.conf.json.
pub const APP_IDENTIFIER: &str = app_identifier!();
/// The app's identifier through 0.17.0. It names what an installation keeps: the
/// app data and agent directories, the login service, the Windows pipe and
/// `PAP_DATA_IDENTIFIER` in src-tauri/installer/windows.nsh. The app still opens
/// links with it as their scheme. Changing it would lose existing data.
pub const DATA_IDENTIFIER: &str = "org.dstack.private-ai-proxy";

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
        let define = format!("!define PAP_DATA_IDENTIFIER \"{DATA_IDENTIFIER}\"");
        assert!(include_str!("../../src-tauri/installer/windows.nsh")
            .lines()
            .any(|line| line == define));
    }
}
