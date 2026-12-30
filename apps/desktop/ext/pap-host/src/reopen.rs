//! Opens the app again after an update renamed its bundle.
//!
//! `nsh_core::restart` opens the path it kept from startup, and nothing is there
//! after the updater moves `Private AI Proxy.app` to `Phala.app`. This does what
//! its `spawn_after_exit` does, for another bundle.

use std::{
    io,
    os::unix::process::CommandExt,
    path::Path,
    process::{Command, Stdio},
};

/// Opens `bundle` through Launch Services once this process has exited. If it
/// has not exited after a minute, nothing opens, so two never run at once.
pub fn open_after_exit(bundle: &Path) -> io::Result<()> {
    Command::new("/bin/sh")
        .arg("-c")
        .arg("i=0; while kill -0 \"$0\" 2>/dev/null; do [ $i -lt 600 ] || exit 1; sleep 0.1; i=$((i+1)); done; exec /usr/bin/open -n \"$1\"")
        .arg(std::process::id().to_string())
        .arg(bundle)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        // Out of the terminal's process group: Ctrl+C there does not stop the wait.
        .process_group(0)
        .spawn()
        .map(drop)
}
