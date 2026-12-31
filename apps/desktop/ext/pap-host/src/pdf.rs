//! Reads PDFs and shrinks pictures for the chat with the bundled `phala-pdf-reader`, a process of
//! its own that gives up files and network. It gets the file and a limit.
//! Only builds with Chat bundle it (`bundle-sidecars.mjs --with-chat`).

use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, Command},
};

const MAX_FILE: usize = 50 * 1024 * 1024;
const TIME: Duration = Duration::from_secs(60);
/// More than 2048 × 2048 pixels take, even when nothing can be packed.
const MAX_PICTURE: u64 = 20 * 1024 * 1024;
const NOT_STARTED: &str = "The file reader could not start";
/// The last page may go over the limit, but not without end.
const MAX_LAST_PAGE: u64 = 16 * 1024 * 1024;

pub(crate) async fn read(file: Vec<u8>, room: u32) -> Result<String, String> {
    let program = program().ok_or(NOT_STARTED)?;
    run(&program, file, room, TIME).await
}

/// The picture with at most `side` pixels on its longer side.
pub(crate) async fn shrink(file: Vec<u8>, side: u32) -> Result<Vec<u8>, String> {
    let program = program().ok_or(NOT_STARTED)?;
    run_picture(&program, file, side, TIME).await
}

async fn run_picture(
    program: &Path,
    file: Vec<u8>,
    side: u32,
    time: Duration,
) -> Result<Vec<u8>, String> {
    let mut child = start(program, &["picture", &side.to_string()], &file)?;
    let (Some(mut input), Some(output)) = (child.stdin.take(), child.stdout.take()) else {
        return Err(NOT_STARTED.into());
    };
    let work = async {
        let write = async {
            let _ = input.write_all(&file).await;
            drop(input);
        };
        let mut made = Vec::new();
        let mut output = output.take(MAX_PICTURE);
        let (_, read) = tokio::join!(write, output.read_to_end(&mut made));
        // At the limit there may be more, for which the program would wait.
        let whole = read.is_ok() && output.limit() > 0;
        (whole && child.wait().await.is_ok_and(|status| status.success())).then_some(made)
    };
    let done = tokio::time::timeout(time, work).await;
    done.map_err(|_| "The picture took too long")?
        .ok_or_else(|| "The picture could not be read".into())
}

/// Beside the app, like the other bundled programs.
fn program() -> Option<PathBuf> {
    let name = format!("phala-pdf-reader{}", std::env::consts::EXE_SUFFIX);
    let bundled = std::env::current_exe().ok()?.parent()?.join(name);
    // `npm run dev:chat` starts the app from another place than its programs.
    #[cfg(debug_assertions)]
    if !bundled.exists() {
        let staged = concat!(env!("CARGO_MANIFEST_DIR"), "/../../src-tauri/binaries");
        return std::fs::read_dir(staged)
            .ok()?
            .flatten()
            .map(|entry| entry.path())
            .find(|path| {
                path.file_name()
                    .is_some_and(|name| name.to_string_lossy().starts_with("phala-pdf-reader-"))
            });
    }
    Some(bundled)
}

/// The program, waiting for the file, with these arguments and nothing of the app.
fn start(program: &Path, arguments: &[&str], file: &[u8]) -> Result<Child, String> {
    if file.len() > MAX_FILE {
        return Err("The file is too large".into());
    }
    let mut command = Command::new(program);
    command
        .args(arguments)
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        // Windows loads its own libraries by this name.
        command.envs(std::env::var_os("SystemRoot").map(|root| ("SystemRoot", root)));
        // CREATE_NO_WINDOW
        command.creation_flags(0x0800_0000);
    }
    command.spawn().map_err(|_| NOT_STARTED.into())
}

/// The program's lines as a JSON array. What it wrote before it failed or ran out of time counts.
async fn run(program: &Path, file: Vec<u8>, room: u32, time: Duration) -> Result<String, String> {
    let mut child = start(program, &[&room.to_string()], &file)?;
    let (Some(mut input), Some(output)) = (child.stdin.take(), child.stdout.take()) else {
        return Err(NOT_STARTED.into());
    };
    let mut lines = BufReader::new(output.take(u64::from(room) * 2 + MAX_LAST_PAGE)).lines();
    let mut reports = Vec::new();
    let reading = async {
        // A program that stops early closes its input: its lines say why.
        let write = async {
            let _ = input.write_all(&file).await;
            drop(input);
        };
        let read = async {
            while let Ok(Some(line)) = lines.next_line().await {
                // The rest of a line that was cut is no report.
                if serde_json::from_str::<serde::de::IgnoredAny>(&line).is_ok() {
                    reports.push(line);
                }
            }
        };
        tokio::join!(write, read);
    };
    if tokio::time::timeout(time, reading).await.is_err() {
        reports.push(r#"{"trouble":"tooSlow"}"#.into());
    }
    let _ = child.kill().await;
    Ok(format!("[{}]", reports.join(",")))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    async fn with(script: &str, time: Duration) -> String {
        let directory = tempfile::tempdir().unwrap();
        let program = directory.path().join("reader");
        std::fs::write(&program, format!("#!/bin/sh\n{script}")).unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        run(&program, vec![b'x'; 1024 * 1024], 100, time)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn pages_before_a_crash_or_a_stall_are_kept() {
        let page = r#"echo '{"text":"one","of":3}'"#;
        assert_eq!(
            with(
                &format!("cat >/dev/null; {page}; printf '{{\"text\":\"tw'; kill -9 $$"),
                TIME
            )
            .await,
            r#"[{"text":"one","of":3}]"#
        );
        assert_eq!(
            with(
                &format!("{page}; exec /bin/sleep 60"),
                Duration::from_millis(500)
            )
            .await,
            r#"[{"text":"one","of":3},{"trouble":"tooSlow"}]"#
        );
    }

    #[tokio::test]
    async fn a_picture_counts_only_when_the_program_ends_well_and_in_time() {
        let shrink = async |script: &str| {
            let directory = tempfile::tempdir().unwrap();
            let program = directory.path().join("reader");
            std::fs::write(&program, format!("#!/bin/sh\n{script}")).unwrap();
            std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
            let file = vec![b'x'; 1024 * 1024];
            run_picture(&program, file, 2048, Duration::from_secs(2)).await
        };
        let made = shrink(r#"/usr/bin/wc -c >/dev/null; printf '%s' "$1 $2""#).await;
        assert_eq!(made.unwrap(), b"picture 2048");
        assert!(shrink("printf half; kill -9 $$").await.is_err());
        assert!(shrink("exec /bin/sleep 60").await.is_err());
        let endless = shrink("/usr/bin/wc -c >/dev/null; exec /usr/bin/yes").await;
        assert_eq!(endless.unwrap_err(), "The picture could not be read");
    }

    #[tokio::test]
    async fn it_gets_the_file_and_the_limit_and_nothing_of_the_app() {
        let seen = with(r#"n=$(/usr/bin/wc -c); echo "{\"text\":\"$1 $((n)) $(/usr/bin/env | /usr/bin/grep -c HOME)\",\"of\":1}""#, TIME).await;
        assert_eq!(seen, r#"[{"text":"100 1048576 0","of":1}]"#);
    }
}
