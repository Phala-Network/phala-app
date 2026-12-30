//! Desktop login supervision and the renderer's first-start notice.

use std::{io, path::Path};

use desktop_core::{client::Client, paths, supervisor};
pub(crate) fn at_startup(client: &Client) -> Option<String> {
    match supervisor::automatic_blockers() {
        supervisor::AutomaticBlockers::Eligible => {}
        blockers @ supervisor::AutomaticBlockers::Environment(_) if !supervisor::enabled() => {
            return supervisor::automatic_skip_notice(blockers);
        }
        _ => return None,
    }
    match supervisor::enable().and_then(|enabled| client.handoff_to_supervisor().map(|_| enabled)) {
        Ok(true) => notice_once(
            "login-service-auto-enable-notice-shown",
            "Phala now runs in the background so protection survives restarts; turn off in Settings.",
        ),
        Ok(false) => None,
        Err(error) => {
            tracing::warn!("Cannot enable Phala backend supervision: {error}");
            None
        }
    }
}

// macOS keeps Open at Login per bundle identifier, and an app cannot read
// another's. The new identifier starts with it off, so ask once.
#[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
const LOGIN_QUESTION: &str = "open-at-login-question-shown";

/// Call before the backend creates the app data.
#[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
pub(crate) fn skip_login_question_on_first_install() {
    if let Ok(data) = paths::app_data_dir() {
        if !data.exists() {
            let _ = record_notice(&data, LOGIN_QUESTION);
        }
    }
}

#[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
pub(crate) fn take_login_question() -> Result<bool, String> {
    if crate::autostart::is_enabled()? {
        return Ok(false);
    }
    record_notice(&paths::app_data_dir()?, LOGIN_QUESTION)
        .map_err(|error| format!("Cannot record the Open at Login question: {error}"))
}

fn notice_once(marker: &str, message: &str) -> Option<String> {
    let data = paths::app_data_dir().ok()?;
    match record_notice(&data, marker) {
        Ok(first) => first.then(|| message.into()),
        Err(error) => {
            tracing::warn!("Cannot record the backend startup notice: {error}");
            Some(message.into())
        }
    }
}

fn record_notice(data: &Path, marker: &str) -> io::Result<bool> {
    desktop_core::private_fs::create_private_dir(data)?;
    match desktop_core::private_fs::write_private(&data.join(marker), "") {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(false),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn automatic_enrollment_notice_is_claimed_only_once() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("app-data");
        let marker = "login-service-auto-enable-notice-shown";
        assert!(super::record_notice(&data, marker).unwrap());
        assert!(!super::record_notice(&data, marker).unwrap());
    }
}
