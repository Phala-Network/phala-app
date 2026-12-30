//! Updates a real app bundle and waits for Launch Services to reopen it.
//!
//! The test's own executable is the app: started from a bundle whose
//! `Resources/role` says `old`, it installs the archive beside it and restarts;
//! reopened from the new bundle, it writes down where it runs.

#[cfg(target_os = "macos")]
fn main() {
    macos::main();
}

#[cfg(not(target_os = "macos"))]
fn main() {}

#[cfg(target_os = "macos")]
mod macos {
    use std::{
        env, fs,
        path::{Path, PathBuf},
        process::Command,
        thread,
        time::{Duration, Instant},
    };

    use nsh_core::restart;
    use nsh_updater::install::Installation;

    const OLD_NAME: &str = "Private AI Proxy.app";
    const NEW_NAME: &str = "Phala.app";
    const ARCHIVE: &str = "update.app.tar.gz";
    const OPENED: &str = "opened";

    pub fn main() {
        let executable = env::current_exe().unwrap();
        let bundle = executable.ancestors().nth(3).unwrap();
        match fs::read_to_string(bundle.join("Contents/Resources/role")).as_deref() {
            Ok("old") => update(&executable, bundle),
            Ok("new") => fs::write(
                bundle.with_file_name(OPENED),
                bundle.file_name().unwrap().to_str().unwrap(),
            )
            .unwrap(),
            _ => tests(),
        }
    }

    /// What 0.17.0 does: it keeps its path from startup, installs, restarts.
    fn update(executable: &Path, bundle: &Path) {
        restart::remember_program();
        Installation::directory(bundle, executable)
            .unwrap()
            .install(&bundle.with_file_name(ARCHIVE))
            .unwrap();
        restart::spawn_after_exit().unwrap();
    }

    fn tests() {
        let reopened = reopened(OLD_NAME, NEW_NAME);
        assert_eq!(reopened.as_deref(), Some(NEW_NAME));
    }

    /// The bundle that runs after `installed` updated itself from an archive
    /// that holds `archived`.
    fn reopened(installed: &str, archived: &str) -> Option<String> {
        let temp = tempfile::tempdir().unwrap();
        // `open` resolves the bundle's path; `/var` is a link.
        let root = temp.path().canonicalize().unwrap();
        let build = root.join("build");
        fs::create_dir(&build).unwrap();
        bundle(&build, archived, "new");
        run(Command::new("/usr/bin/tar")
            .arg("-czf")
            .arg(root.join(ARCHIVE))
            .arg("-C")
            .arg(&build)
            .arg(archived));
        run(&mut Command::new(bundle(&root, installed, "old")));

        let deadline = Instant::now() + Duration::from_secs(20);
        while Instant::now() < deadline {
            if let Ok(name) = fs::read_to_string(root.join(OPENED)) {
                if !name.is_empty() {
                    return Some(name);
                }
            }
            thread::sleep(Duration::from_millis(100));
        }
        eprintln!(
            "installed: {:?}",
            fs::read_dir(&root)
                .unwrap()
                .flatten()
                .map(|entry| entry.file_name())
                .collect::<Vec<_>>()
        );
        None
    }

    /// Writes a signed app that runs this executable, and returns its path.
    fn bundle(directory: &Path, name: &str, role: &str) -> PathBuf {
        let bundle = directory.join(name);
        let executable = bundle.join("Contents/MacOS/app");
        fs::create_dir_all(executable.parent().unwrap()).unwrap();
        fs::create_dir(bundle.join("Contents/Resources")).unwrap();
        fs::copy(env::current_exe().unwrap(), &executable).unwrap();
        fs::write(bundle.join("Contents/Resources/role"), role).unwrap();
        fs::write(
            bundle.join("Contents/Info.plist"),
            format!(
                r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>app</string>
<key>CFBundleIdentifier</key><string>org.example.update-reopen.{role}</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
</dict></plist>
"#
            ),
        )
        .unwrap();
        run(Command::new("/usr/bin/codesign")
            .args(["--force", "--sign", "-"])
            .arg(&bundle));
        executable
    }

    fn run(command: &mut Command) {
        assert!(command.status().unwrap().success(), "{command:?} failed");
    }
}
