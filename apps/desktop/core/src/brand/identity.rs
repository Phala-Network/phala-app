//! What tells an installation of the released app apart from another app.

/// The name people see. `name` and `window.title` in nsh.json, `productName` in
/// src-tauri/tauri.macos.conf.json and `PAP_DISPLAY_NAME` in
/// src-tauri/installer/windows.nsh.
pub const PRODUCT_NAME: &str = "Phala";
/// `productName` in src-tauri/tauri.conf.json. It keys the installed app: the
/// Windows install directory, uninstall and startup entries, the Linux packages
/// and the WinGet identifier. It also named the macOS app before `Phala.app`. Changing it would install a second copy. Connected
/// agents also store it as the provider name.
pub const INSTALL_NAME: &str = "Private AI Proxy";
/// `id` in nsh.json and `identifier` in src-tauri/tauri.conf.json: the macOS
/// bundle identifier, the Windows AppUserModelID and the Linux desktop entry. The
/// Mac App Store build overrides it in src-tauri/tauri.appstore.conf.json.
pub const APP_IDENTIFIER: &str = "com.phala.app";
/// The link that brings the app back after a sign-in in the browser.
pub const ACCOUNT_RETURN_URL: &str = "com.phala.app://oauth/return";
/// The app's identifier through 0.17.0. It names what an installation keeps: the
/// app data and agent directories, the login service, the Windows pipe and
/// `DATA_IDENTIFIER` in src-tauri/installer/windows.nsh. The app still opens
/// links with it as their scheme. Changing it would lose existing data.
pub const DATA_IDENTIFIER: &str = "org.dstack.private-ai-proxy";
/// The settings directory under `~/.config` (`$XDG_CONFIG_HOME` on Linux).
pub const CONFIG_DIR_NAME: &str = "private-ai-proxy";
/// Test-only override for the home directory (and the app data directory).
pub const HOME_OVERRIDE_ENV: &str = "PRIVATE_AI_PROXY_HOME";
/// Exact app-data override used by sandboxed desktop distributions.
pub const APP_DATA_OVERRIDE_ENV: &str = "PRIVATE_AI_PROXY_DATA_DIR";
/// Exact override for the settings directory (`config.toml`, `credentials.toml`).
pub const CONFIG_OVERRIDE_ENV: &str = "PRIVATE_AI_PROXY_CONFIG_DIR";
/// `1` or `true` enables application debug events (`logging`).
pub const DEBUG_ENV: &str = "PRIVATE_AI_PROXY_DEBUG";
pub const LOCAL_API_PORT: u16 = 4180;
/// Clear of the Local API.
pub const WEB_UI_PORT: u16 = 4182;
