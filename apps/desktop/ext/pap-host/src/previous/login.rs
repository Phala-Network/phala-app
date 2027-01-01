//! macOS keeps Open at Login per bundle identifier, and an app cannot read
//! another's. The new identifier starts with it off, so the app asks once.

use desktop_core::paths;

use crate::{autostart, supervision::record_notice};

const QUESTION: &str = "open-at-login-question-shown";

/// Call before the backend creates the app data.
pub fn skip_on_first_install() {
    if let Ok(data) = paths::app_data_dir() {
        if !data.exists() {
            let _ = record_notice(&data, QUESTION);
        }
    }
}

/// Whether to ask; true at most once.
pub fn take_question() -> Result<bool, String> {
    if autostart::is_enabled()? {
        return Ok(false);
    }
    record_notice(&paths::app_data_dir()?, QUESTION)
        .map_err(|error| format!("Cannot record the Open at Login question: {error}"))
}
