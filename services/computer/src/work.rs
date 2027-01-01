//! The owner's requests, each carried out in a box of its own. They go on in tasks
//! that no leaving client can break off halfway: each ends its box first.

use std::io;
use std::process::Stdio;
use std::time::Duration;

use axum::body::Body;
use bytes::{Bytes, BytesMut};
use futures_util::{TryStreamExt, stream};
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite};
use tokio::net::unix::pipe;
use tokio::process::ChildStderr;
use tokio::sync::{OwnedMutexGuard, mpsc};
use tokio::time::{Instant, sleep_until, timeout, timeout_at};
use tokio_util::io::StreamReader;

use crate::App;
use crate::cell::{Cell, Limit, Role};
use crate::routes::{Error, FILE_LIMIT, Result};

/// How long a file, or all files, may take on their way.
const FILE_TIME: Duration = Duration::from_secs(30);
const WORKSPACE_TIME: Duration = Duration::from_secs(120);
const OUTPUT_LIMIT: usize = 10 * 1024 * 1024;
/// A command that says nothing still shows that the computer is there.
const BEAT: Duration = Duration::from_secs(10);
const PIECE: usize = 32 * 1024;
const PIECES: usize = 16;
/// How much of a program's complaint is passed on.
const COMPLAINT: u64 = 1024;

/// What is sent while it is made. Without its receiver nobody wants it any more.
type Sender = mpsc::Sender<io::Result<Bytes>>;

fn streamed(mut receiver: mpsc::Receiver<io::Result<Bytes>>) -> Body {
    Body::from_stream(stream::poll_fn(move |context| receiver.poll_recv(context)))
}

impl App {
    /// Waits until nothing else runs.
    async fn turn(&self) -> OwnedMutexGuard<Cell> {
        self.cell.clone().lock_owned().await
    }

    /// Ends the box. A computer that cannot do that is of no use, and not safe.
    async fn end_box(&self, cell: &mut Cell) -> Option<Limit> {
        self.touch();
        match cell.end().await {
            Ok(limit) => limit,
            Err(error) => {
                tracing::error!(%error, "a box did not end");
                self.end.cancel();
                None
            }
        }
    }
}

/// How a command ended by itself or was ended.
enum Ended {
    Exit(i32),
    Killed(&'static str),
    /// Nobody listens any more.
    Left,
}

/// Lines of JSON: `output` as it comes, then one with `exit` or `killed`. Empty lines
/// mean that it still runs. It is killed when the reader leaves.
pub fn run_command(app: App, command: String, seconds: u64) -> Body {
    let (sender, receiver) = mpsc::channel(PIECES);
    tokio::spawn(async move {
        let mut cell = tokio::select! {
            cell = app.turn() => cell,
            () = sender.closed() => return,
        };
        let deadline = Instant::now() + Duration::from_secs(seconds);
        let ended = tokio::select! {
            ended = follow(&mut cell, &command, &sender) => ended,
            () = sleep_until(deadline) => Ok(Ended::Killed("time")),
            () = sender.closed() => Ok(Ended::Left),
            () = app.end.cancelled() => Ok(Ended::Left),
        };
        let limit = app.end_box(&mut cell).await;
        let last = match (ended, limit) {
            (Ok(Ended::Left), _) => return,
            (Err(error), None) => {
                // The reader sees that the answer is not complete.
                tracing::error!(%error, "a command could not be run");
                let _ = sender.send(Err(error)).await;
                return;
            }
            (Ok(Ended::Killed(by)), _) => json!({ "killed": by }),
            (_, Some(Limit::Memory)) => json!({ "killed": "memory" }),
            // gVisor breaks when it gets no more threads. A command that went well
            // without them did not need them.
            (Ok(Ended::Exit(0)), Some(Limit::Processes)) => json!({ "exit": 0 }),
            (_, Some(Limit::Processes)) => json!({ "killed": "processes" }),
            (Ok(Ended::Exit(code)), None) => json!({ "exit": code }),
        };
        drop(cell);
        let _ = sender.send(Ok(line(&last))).await;
    });
    streamed(receiver)
}

fn line(value: &Value) -> Bytes {
    format!("{value}\n").into()
}

async fn follow(cell: &mut Cell, command: &str, sender: &Sender) -> io::Result<Ended> {
    // One pipe for both, so that the order stays.
    let (output, input) = io::pipe()?;
    let ends = [Stdio::null(), input.try_clone()?.into(), input.into()];
    let mut child = cell
        .start(Role::User, &["bash", "-c", command], ends)
        .await?;
    let mut output = pipe::Receiver::from_owned_fd(output.into())?;
    let mut waiting = BytesMut::new();
    let mut length = 0;
    loop {
        let read = timeout(BEAT, output.read_buf(&mut waiting)).await;
        let said = match read {
            Err(_) => Bytes::from_static(b"\n"),
            Ok(read) => {
                let read = read?;
                length += read;
                if length > OUTPUT_LIMIT {
                    return Ok(Ended::Killed("output"));
                }
                let text = take_text(&mut waiting, read == 0);
                if read == 0 && text.is_empty() {
                    break;
                }
                if text.is_empty() {
                    continue;
                }
                line(&json!({ "output": text }))
            }
        };
        if sender.send(Ok(said)).await.is_err() {
            return Ok(Ended::Left);
        }
    }
    // It may have closed its output and still run.
    let status = loop {
        match timeout(BEAT, child.wait()).await {
            Ok(status) => break status?,
            Err(_) if sender.send(Ok(Bytes::from_static(b"\n"))).await.is_err() => {
                return Ok(Ended::Left);
            }
            Err(_) => {}
        }
    };
    if !status.success() && !cell.has_started().await {
        return Err(io::Error::other(format!("gVisor ended with {status}")));
    }
    Ok(Ended::Exit(status.code().unwrap_or(-1)))
}

/// What can be read of these bytes as text. The beginning of a character waits for
/// its end, unless nothing follows.
fn take_text(bytes: &mut BytesMut, all: bool) -> String {
    let unfinished = bytes.utf8_chunks().last().map_or(0, |chunk| {
        let rest = chunk.invalid();
        let waits = std::str::from_utf8(rest).is_err_and(|error| error.error_len().is_none());
        if waits && !all { rest.len() } else { 0 }
    });
    let whole = bytes.split_to(bytes.len() - unfinished);
    String::from_utf8_lossy(&whole).into_owned()
}

pub async fn read_file(app: App, path: String) -> Result<Bytes> {
    let most = (FILE_LIMIT + 1).to_string();
    let script =
        r#"[ -f "$1" ] || { echo "$1: no such file" >&2; exit 1; }; exec head -c "$2" -- "$1""#;
    let program = ["bash", "-c", script, "bash", &path, &most].map(String::from);
    let mut content = Vec::new();
    let work = async move {
        let input: &[u8] = &[];
        carry(app, Role::User, program, input, &mut content, FILE_TIME).await?;
        Ok(content)
    };
    let content = done(work).await?;
    if content.len() > FILE_LIMIT {
        return Err(Error::TooLarge);
    }
    Ok(content.into())
}

pub async fn write_file(app: App, path: String, content: Bytes) -> Result<()> {
    // In one step, so that what breaks off leaves the file as it was. A link is followed.
    let script = r#"
        [[ $1 != */ ]] && IFS= read -r -d '' file < <(realpath -mz -- "$1") ||
            { echo "$1: no name of a file" >&2; exit 1; }
        mkdir -p -- "${file%/*}/" && new=$(mktemp -- "${file%/*}/.new-XXXXXX") || exit 1
        trap 'rm -f -- "$new"' EXIT
        cat > "$new" || exit 1
        if [ -e "$file" ]; then chmod --reference="$file" -- "$new"; else chmod 644 -- "$new"; fi &&
            mv -fT -- "$new" "$file""#;
    let program = ["bash", "-c", script, "bash", &path].map(String::from);
    done(async move {
        let output = tokio::io::sink();
        carry(app, Role::User, program, &content[..], output, FILE_TIME).await
    })
    .await
}

/// Puts a file beside what is there: another one of its name stays, and this gets a
/// free name. So does its folder, if something else has that name. Returns its path.
pub async fn add_file(app: App, path: String, content: Bytes) -> Result<String> {
    let script = r#"
        path=./$1 folder=${path%/*} name=${path##*/} stem=$name ending=
        [[ $name =~ ^(.+)(\.[^.]{1,16})$ ]] && stem=${BASH_REMATCH[1]} ending=${BASH_REMATCH[2]}
        too_long() { local LC_ALL=C; [ ${#1} -gt 255 ]; }
        # A link could lead out of what is saved. It stays, as a file and a closed folder.
        asked=$folder
        for ((number = 2; ; number++)); do
            [ -e "$folder" ] || [ -L "$folder" ] || mkdir -p -- "$folder" || exit 1
            [ "$(cd -- "$folder" 2>/dev/null && pwd -P)" = "/workspace${folder#.}" ] &&
                [ -w "$folder" ] && break
            [ $number -lt 100 ] || { echo "There is no folder for it." >&2; exit 1; }
            folder="$asked ($number)"
        done
        new=$(mktemp -p "$folder") || exit 1
        trap 'rm -f -- "$new"' EXIT
        cat > "$new" && chmod 644 -- "$new" || exit 1
        for ((number = 2; ; number++)); do
            file=$folder/$name
            [ -f "$file" ] && cmp -s -- "$new" "$file" && break
            if [ ! -e "$file" ] && [ ! -L "$file" ]; then
                mv -T -- "$new" "$file" || exit 1
                break
            fi
            while name="$stem ($number)$ending"; too_long "$name"; do stem=${stem%?}; done
        done
        printf %s "${file#./}""#;
    let program = ["bash", "-c", script, "bash", &path].map(String::from);
    done(async move {
        let mut placed = Vec::new();
        carry(
            app,
            Role::User,
            program,
            &content[..],
            &mut placed,
            FILE_TIME,
        )
        .await?;
        String::from_utf8(placed).map_err(|_| Error::Failed)
    })
    .await
}

/// Unpacks an archive that `save` made. If that breaks off, the computer ends: nobody
/// could tell half of the files from all of them, and they would be saved like that.
pub async fn load(app: App, archive: Body) -> Result<()> {
    let program = ["tar", "-xzp", "--no-same-owner"].map(String::from);
    done(async move {
        if !app.turn().await.is_empty().await? {
            return Err(Error::NotEmpty);
        }
        let archive = StreamReader::new(archive.into_data_stream().map_err(io::Error::other));
        let output = tokio::io::sink();
        let end = app.end.clone();
        let unpacked = carry(app, Role::User, program, archive, output, WORKSPACE_TIME).await;
        if unpacked.is_err() {
            end.cancel();
        }
        unpacked
    })
    .await
}

/// All files as one archive. If it fails, the answer breaks off.
pub fn save(app: App) -> Body {
    let (sender, receiver) = mpsc::channel(PIECES);
    let program = ["tar", "-cS", "-I", "gzip -1", "."].map(String::from);
    tokio::spawn(async move {
        let (output, input) = tokio::io::duplex(PIECE);
        // Its end goes with it, so that the box ends when the reader leaves.
        let pass = async {
            let mut output = output;
            loop {
                let mut piece = BytesMut::with_capacity(PIECE);
                match output.read_buf(&mut piece).await {
                    Ok(0) | Err(_) => return true,
                    Ok(_) if sender.send(Ok(piece.freeze())).await.is_err() => return false,
                    Ok(_) => {}
                }
            }
        };
        let empty: &[u8] = &[];
        // It drops its end when it is over, and then `pass` is too.
        let work = carry(app, Role::Reader, program, empty, input, WORKSPACE_TIME);
        let (saved, listens) = tokio::join!(work, pass);
        if listens && saved.is_err() {
            let _ = sender.send(Err(io::Error::other("not saved"))).await;
        }
    });
    streamed(receiver)
}

/// Lets work go on to its end when its client leaves.
async fn done<T: Send + 'static>(
    work: impl Future<Output = Result<T>> + Send + 'static,
) -> Result<T> {
    tokio::spawn(work).await.map_err(|_| Error::Failed)?
}

/// Runs one of our own programs in a box, from this input to this output.
async fn carry<const N: usize>(
    app: App,
    role: Role,
    program: [String; N],
    mut input: impl AsyncRead + Unpin,
    mut output: impl AsyncWrite + Unpin,
    time: Duration,
) -> Result<()> {
    let mut cell = app.turn().await;
    let ends = [Stdio::piped(), Stdio::piped(), Stdio::piped()];
    let work = async {
        let program = program.each_ref().map(String::as_str);
        let mut child = cell.start(role, &program, ends).await?;
        let (Some(mut to), Some(mut from), Some(errors)) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take())
        else {
            return Err(Error::Failed);
        };
        let give = async {
            // It may end before it has read everything, and says why.
            let given = tokio::io::copy(&mut input, &mut to).await;
            drop(to);
            given
        };
        // If nobody takes its output, it never ends by itself.
        let take = tokio::io::copy(&mut from, &mut output);
        let rest = async { Ok(tokio::join!(give, complaint(errors))) };
        let (_, (given, complaint)) = tokio::try_join!(take, rest)?;
        if !child.wait().await?.success() {
            return Err(match cell.has_started().await {
                true => Error::Refused(complaint),
                false => io::Error::other("there was no box").into(),
            });
        }
        given?;
        Ok(())
    };
    let until = Instant::now() + time;
    let result = tokio::select! {
        result = timeout_at(until, work) => {
            result.unwrap_or_else(|_| Err(Error::Refused("it took too long".into())))
        }
        () = app.end.cancelled() => Err(Error::Failed),
    };
    match (app.end_box(&mut cell).await, result) {
        (Some(Limit::Memory), Err(_)) => Err(Error::Refused("out of memory".into())),
        (_, result) => result,
    }
}

async fn complaint(mut errors: ChildStderr) -> String {
    let mut text = Vec::new();
    let _ = (&mut errors).take(COMPLAINT).read_to_end(&mut text).await;
    // It must not wait for somebody to read the rest.
    let _ = tokio::io::copy(&mut errors, &mut tokio::io::sink()).await;
    String::from_utf8_lossy(&text).trim_end().to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_character_that_arrives_in_pieces_stays_whole() {
        let mut bytes = BytesMut::new();
        let mut text = String::new();
        for byte in "a€😀".bytes().chain([0xff]).chain("é".bytes().take(1)) {
            bytes.extend_from_slice(&[byte]);
            text += &take_text(&mut bytes, false);
        }
        assert_eq!(text, "a€😀\u{fffd}");
        assert_eq!(take_text(&mut bytes, true), "\u{fffd}");
    }
}
