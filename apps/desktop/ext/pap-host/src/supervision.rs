//! Desktop login supervision and the renderer's first-start notice.

use std::{io, path::Path};

use desktop_core::{
    client::Client,
    paths, supervisor,
    text::{Message, Text},
};

pub(crate) fn at_startup(client: &Client) -> Option<Message> {
    match supervisor::automatic_blockers() {
        supervisor::AutomaticBlockers::Eligible => {}
        blockers @ supervisor::AutomaticBlockers::Environment(_) if !supervisor::enabled() => {
            return supervisor::automatic_skip_notice(blockers).map(Message::from);
        }
        _ => return None,
    }
    let enabled = supervisor::enable()
        .map_err(Message::from)
        .and_then(|enabled| client.handoff_to_supervisor().map(|_| enabled));
    match enabled {
        Ok(true) => notice_once(
            "login-service-auto-enable-notice-shown",
            Text::RunsInBackground,
        ),
        Ok(false) => None,
        Err(error) => {
            tracing::warn!("Cannot enable Phala backend supervision: {error}");
            None
        }
    }
}

fn notice_once(marker: &str, message: Text) -> Option<Message> {
    let data = paths::app_data_dir().ok()?;
    match record_notice(&data, marker) {
        Ok(first) => first.then(|| message.into()),
        Err(error) => {
            tracing::warn!("Cannot record the backend startup notice: {error}");
            Some(message.into())
        }
    }
}

pub(crate) fn record_notice(data: &Path, marker: &str) -> io::Result<bool> {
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
