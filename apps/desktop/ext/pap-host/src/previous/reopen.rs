//! Opens the app again after an update renamed its bundle: NSH's restart opens
//! the path the app started from, and nothing is there once the updater has
//! moved `Private AI Proxy.app` to `Phala.app`.

use std::{
    env, io,
    os::unix::process::CommandExt,
    process::{Command, Stdio},
};

use desktop_core::brand::PRODUCT_NAME;

/// If this app's bundle was renamed, opens it through Launch Services once this
/// process has exited, as NSH's `spawn_after_exit` does, and returns true. After
/// a minute it gives up, so two never run at once.
pub fn open_renamed() -> io::Result<bool> {
    // macOS keeps reporting the path that the process started from.
    let executable = env::current_exe()?;
    // <name>.app/Contents/MacOS/<executable>
    let Some(started) = executable.ancestors().nth(3) else {
        return Ok(false);
    };
    let renamed = started.with_file_name(format!("{PRODUCT_NAME}.app"));
    if started.exists() || !renamed.exists() {
        return Ok(false);
    }
    Command::new("/bin/sh")
        .arg("-c")
        .arg("i=0; while kill -0 \"$0\" 2>/dev/null; do [ $i -lt 600 ] || exit 1; sleep 0.1; i=$((i+1)); done; exec /usr/bin/open -n \"$1\"")
        .arg(std::process::id().to_string())
        .arg(renamed)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        // Out of the terminal's process group: Ctrl+C there does not stop the wait.
        .process_group(0)
        .spawn()?;
    Ok(true)
}
