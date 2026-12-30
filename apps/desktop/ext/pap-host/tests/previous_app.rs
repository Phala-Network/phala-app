//! Quits a running copy of the app with the previous identifier and moves it to
//! the Trash. The test's own executable is that app when it runs from a bundle.

#[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
#[path = "../src/previous.rs"]
#[allow(dead_code, unused_imports)]
mod previous;

#[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
fn main() {
    use std::{
        env, fs,
        process::Command,
        thread,
        time::{Duration, Instant},
    };

    use desktop_core::brand::DATA_IDENTIFIER;
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSApplication, NSRunningApplication};
    use objc2_foundation::NSString;

    let test = env::current_exe().unwrap();
    if test
        .ancestors()
        .any(|path| path.extension().is_some_and(|name| name == "app"))
    {
        NSApplication::sharedApplication(MainThreadMarker::new().unwrap()).run();
        return;
    }

    let running = || {
        NSRunningApplication::runningApplicationsWithBundleIdentifier(&NSString::from_str(
            DATA_IDENTIFIER,
        ))
        .len()
    };
    assert_eq!(running(), 0, "The previous app is already running");
    let temp = tempfile::tempdir_in(env::home_dir().unwrap()).unwrap();
    let name = format!("Private AI Proxy test {}.app", std::process::id());
    let bundle = temp.path().canonicalize().unwrap().join(&name);
    let executable = bundle.join("Contents/MacOS/app");
    fs::create_dir_all(executable.parent().unwrap()).unwrap();
    fs::copy(test, &executable).unwrap();
    fs::write(
        bundle.join("Contents/Info.plist"),
        format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>app</string>
<key>CFBundleIdentifier</key><string>{DATA_IDENTIFIER}</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
</dict></plist>
"#
        ),
    )
    .unwrap();
    for command in [
        Command::new("/usr/bin/codesign").args(["--force", "--sign", "-"]),
        Command::new("/usr/bin/open").arg("-n"),
    ] {
        assert!(command.arg(&bundle).status().unwrap().success());
    }
    let deadline = Instant::now() + Duration::from_secs(20);
    while running() == 0 {
        assert!(Instant::now() < deadline, "The app did not open");
        thread::sleep(Duration::from_millis(100));
    }

    previous::retire(&bundle).unwrap();
    assert_eq!(running(), 0, "The app is still running");
    assert!(!bundle.exists());
    let trashed = env::home_dir().unwrap().join(".Trash").join(name);
    assert!(
        trashed.join("Contents/Info.plist").is_file(),
        "The app is not in the Trash"
    );
    fs::remove_dir_all(trashed).unwrap();
}

#[cfg(not(all(target_os = "macos", not(feature = "mac-app-store"))))]
fn main() {}
