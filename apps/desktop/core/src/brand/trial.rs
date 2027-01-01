//! The identity of the Chat trial. Nothing here may be that of `identity.rs`:
//! both apps run on one computer. The installers' side is in
//! src-tauri/tauri.trial.conf.json and src-tauri/installer/windows-trial.nsh.

pub const PRODUCT_NAME: &str = "Phala Chat Trial";
pub const INSTALL_NAME: &str = PRODUCT_NAME;
#[macro_export]
macro_rules! app_identifier {
    () => {
        "com.phala.chat.trial"
    };
}
pub const APP_IDENTIFIER: &str = app_identifier!();
pub const DATA_IDENTIFIER: &str = APP_IDENTIFIER;
pub const CONFIG_DIR_NAME: &str = "phala-chat-trial";
pub const LOCAL_API_PORT: u16 = 4190;
pub const WEB_UI_PORT: u16 = 4192;
