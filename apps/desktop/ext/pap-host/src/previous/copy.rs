//! The copy of this app from before its bundle identifier changed: installing
//! this version from the disk image leaves `Private AI Proxy.app` beside
//! `Phala.app`, and its background service keeps this one from starting.

use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};

use desktop_core::{
    brand::{DATA_IDENTIFIER, INSTALL_NAME, PRODUCT_NAME},
    client::Client,
    launch::observe_exit,
};
use objc2_app_kit::NSRunningApplication;
use objc2_foundation::{NSFileManager, NSString, NSURL};

const QUIT_TIMEOUT: Duration = Duration::from_secs(15);

/// The previous copy beside this app, if its signature proves it is ours.
pub fn find() -> Option<PathBuf> {
    let executable = std::env::current_exe().ok()?.canonicalize().ok()?;
    // Phala.app/Contents/MacOS/<executable>
    let bundle = executable.ancestors().nth(3)?;
    if bundle.file_name()? != format!("{PRODUCT_NAME}.app").as_str() {
        return None;
    }
    let previous = bundle.with_file_name(format!("{INSTALL_NAME}.app"));
    (fs::symlink_metadata(&previous).is_ok_and(|metadata| metadata.is_dir())
        && is_previous(&previous, &team(bundle)?))
    .then_some(previous)
}

fn service(previous: &Path) -> PathBuf {
    previous.join("Contents/MacOS/private-ai-proxy-service")
}

/// Whether there is a previous copy, and whether the running background service
/// is its own. `idle` includes unknown: the copy can be replaced even if that
/// service gives no answer.
pub fn status(client: &Client) -> &'static str {
    let Some(previous) = find() else {
        return "absent";
    };
    match client.runs(&service(&previous)) {
        Ok(true) => "running",
        Ok(false) => "idle",
        Err(error) => {
            tracing::warn!("Cannot identify the running background service: {error}");
            "idle"
        }
    }
}

/// Quits the previous copy, moves it to the Trash and stops its background
/// service as an update does. This app takes over once it restarts.
pub fn replace(client: &Client) -> Result<(), String> {
    let previous = find().ok_or("The earlier version is no longer there.")?;
    retire(&previous)?;
    // Without its app, the login service is replaced at the next start anyway.
    if let Err(error) = client.stop_replaced(&service(&previous)) {
        tracing::warn!("Cannot stop the earlier version's background service: {error}");
    }
    Ok(())
}

/// Quits `bundle` and moves it to the Trash. The caller has checked whose it is.
pub fn retire(bundle: &Path) -> Result<(), String> {
    quit(bundle)?;
    let path = NSString::from_str(&bundle.to_string_lossy());
    NSFileManager::defaultManager()
        .trashItemAtURL_resultingItemURL_error(&NSURL::fileURLWithPath(&path), None)
        .map_err(|error| {
            tracing::warn!("Cannot move the earlier version to the Trash: {error}");
            format!("Cannot move {INSTALL_NAME} to the Trash. Move it there in Finder, then reopen {PRODUCT_NAME}.")
        })
}

fn quit(bundle: &Path) -> Result<(), String> {
    let identifier = NSString::from_str(DATA_IDENTIFIER);
    for app in &NSRunningApplication::runningApplicationsWithBundleIdentifier(&identifier) {
        let path = app.bundleURL().and_then(|url| url.path());
        if path
            .and_then(|path| Path::new(&path.to_string()).canonicalize().ok())
            .as_deref()
            != Some(bundle)
        {
            continue;
        }
        let exit = u32::try_from(app.processIdentifier())
            .map_err(|_| "Cannot identify the earlier version".to_string())
            .and_then(observe_exit)?;
        app.terminate();
        exit.wait(QUIT_TIMEOUT)
            .map_err(|_| format!("{INSTALL_NAME} is still open. Quit it, then try again."))?;
    }
    Ok(())
}

/// The team that signed `bundle`. Ad hoc signatures have none.
fn team(bundle: &Path) -> Option<String> {
    let output = Command::new("/usr/bin/codesign")
        .args(["--display", "--verbose=2"])
        .arg(bundle)
        .output()
        .ok()?;
    String::from_utf8_lossy(&output.stderr)
        .lines()
        .find_map(|line| line.strip_prefix("TeamIdentifier="))
        .filter(|team| team.len() == 10 && team.bytes().all(|byte| byte.is_ascii_alphanumeric()))
        .map(ToOwned::to_owned)
}

/// Whether `bundle` is intact, has the previous identifier and is signed for
/// distribution outside the App Store by `team`. The App Store app has the same
/// identifier, and is not ours to remove.
fn is_previous(bundle: &Path, team: &str) -> bool {
    // Developer ID requirement: Apple TN3127, "Inside Code Signing: Requirements".
    let requirement = format!(
        "=identifier \"{DATA_IDENTIFIER}\" and anchor apple generic \
         and certificate 1[field.1.2.840.113635.100.6.2.6] exists \
         and certificate leaf[field.1.2.840.113635.100.6.1.13] exists \
         and certificate leaf[subject.OU] = \"{team}\""
    );
    Command::new("/usr/bin/codesign")
        .args(["--verify", "--deep", "--strict", "-R", &requirement])
        .arg(bundle)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_app_without_our_signature_is_never_ours() {
        let temp = tempfile::tempdir().unwrap();
        let bundle = temp.path().join("Private AI Proxy.app");
        let executable = bundle.join("Contents/MacOS/app");
        fs::create_dir_all(executable.parent().unwrap()).unwrap();
        fs::copy(std::env::current_exe().unwrap(), &executable).unwrap();
        fs::write(
            bundle.join("Contents/Info.plist"),
            format!(
                r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>app</string>
<key>CFBundleIdentifier</key><string>{DATA_IDENTIFIER}</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
"#
            ),
        )
        .unwrap();
        let signed = Command::new("/usr/bin/codesign")
            .args(["--force", "--sign", "-"])
            .arg(&bundle)
            .status()
            .unwrap();
        assert!(signed.success());
        assert_eq!(team(&bundle), None);
        assert!(!is_previous(&bundle, "ABCDE12345"));
    }

    /// `PREVIOUS_APP` is the app from the published 0.17.0 disk image.
    #[test]
    #[ignore = "needs a published release"]
    fn the_published_app_is_ours_only_for_its_team() {
        let bundle = PathBuf::from(std::env::var_os("PREVIOUS_APP").unwrap());
        assert!(is_previous(&bundle, &team(&bundle).unwrap()));
        assert!(!is_previous(&bundle, "ABCDE12345"));
    }
}
