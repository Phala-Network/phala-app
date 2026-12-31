//! The box: every command gets a new one, made by gVisor, and only `/workspace`
//! stays from one to the next. When a command is over, the kernel ends everything
//! in the box's group at once, so nothing is left of it.
//!
//! What lies in `/workspace` is hostile. This program never opens it: whatever
//! reads or writes there is a program inside a box.

use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use rustix::fs::statvfs;
use rustix::mount::{MountFlags, mount_remount};
use serde_json::{Value, json};
use tokio::fs;
use tokio::process::{Child, Command};
use tokio::time::{sleep, timeout};

const GROUPS: &str = "/sys/fs/cgroup";
/// Memory of the box, with all files of the workspace.
const MEMORY: &str = "3G";
const PROCESSES: &str = "400";
const END_TIME: Duration = Duration::from_secs(10);
/// The ordinary user of the box. `/workspace` belongs to it.
const USER: u32 = 1000;

pub struct Config {
    /// gVisor's program.
    pub runsc: PathBuf,
    /// The system folder of the box.
    pub root: PathBuf,
    /// A folder in memory, for the owner's files.
    pub workspace: PathBuf,
    /// A folder in memory. The commands stand in it while they run.
    pub state: PathBuf,
    /// How long the owner may ask for nothing before the computer ends.
    pub idle: Duration,
    /// How long it waits for an owner before it ends.
    pub blank: Duration,
}

/// As whom a program runs in the box.
#[derive(Clone, Copy, PartialEq)]
pub enum Role {
    /// Without any rights.
    User,
    /// Reads every file, and changes none that is not its own: for saving them,
    /// also those that the user closed to itself.
    Reader,
}

/// What ended a box besides its program.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Limit {
    Memory,
    Processes,
}

pub struct Cell {
    config: Config,
    boxes: u64,
    /// How often each limit was reached before.
    reached: [u64; 2],
}

impl Cell {
    pub async fn new(config: Config) -> io::Result<Self> {
        // Docker mounts it so that nothing can be written.
        let flags = MountFlags::NOSUID | MountFlags::NODEV | MountFlags::NOEXEC;
        mount_remount(GROUPS, flags, "")?;
        let own = group("supervisor");
        fs::create_dir_all(&own).await?;
        // A group with members cannot give limits to its children.
        for process in fs::read_to_string(group("cgroup.procs")).await?.lines() {
            // It may have ended.
            let _ = fs::write(own.join("cgroup.procs"), process).await;
        }
        let controllers = "+memory +pids +cpu";
        fs::write(group("cgroup.subtree_control"), controllers).await?;
        // It holds commands and files too, and none may reach a disk.
        fs::write(own.join("memory.swap.max"), "0").await?;
        let limited = group("box");
        fs::create_dir_all(&limited).await?;
        for (limit, value) in [
            ("memory.max", MEMORY),
            ("memory.swap.max", "0"),
            // Half a box is of no use.
            ("memory.oom.group", "1"),
            ("pids.max", PROCESSES),
        ] {
            fs::write(limited.join(limit), value).await?;
        }
        fs::create_dir_all(&config.state).await?;
        let mut cell = Self {
            config,
            boxes: 0,
            reached: [0; 2],
        };
        cell.reached = cell.count_limits().await?;
        Ok(cell)
    }

    pub fn idle(&self) -> Duration {
        self.config.idle
    }

    pub fn blank(&self) -> Duration {
        self.config.blank
    }

    /// Bytes that the files take.
    pub fn used(&self) -> io::Result<u64> {
        let disk = statvfs(&self.config.workspace)?;
        Ok((disk.f_blocks - disk.f_bfree) * disk.f_frsize)
    }

    pub async fn is_empty(&self) -> io::Result<bool> {
        let mut entries = fs::read_dir(&self.config.workspace).await?;
        Ok(entries.next_entry().await?.is_none())
    }

    /// Starts a program in a new box. `end` has to follow, whatever happens.
    pub async fn start(
        &mut self,
        role: Role,
        program: &[&str],
        [input, output, errors]: [Stdio; 3],
    ) -> io::Result<Child> {
        // Its owner can close the folder itself, and nothing would work any more.
        let open = std::os::unix::fs::PermissionsExt::from_mode(0o755);
        fs::set_permissions(&self.config.workspace, open).await?;
        self.boxes += 1;
        let spec = self.spec(role, program).to_string();
        fs::write(self.config.state.join("config.json"), spec).await?;
        // It joins the group before there is anything of the box.
        let mut command = Command::new("sh");
        command
            .args(["-c", r#"echo 0 > "$0" && exec "$@""#])
            .arg(group("box").join("cgroup.procs"))
            .arg(&self.config.runsc)
            .args(self.runsc())
            .args(["--platform=systrap", "--network=none", "--ignore-cgroups"])
            .args(["run", "--bundle"])
            .arg(&self.config.state)
            .arg("--pid-file")
            .arg(self.note())
            .arg(self.name());
        command.stdin(input).stdout(output).stderr(errors);
        // If it is given up before it has joined the group, `end` would miss it.
        command.kill_on_drop(true);
        command.env_clear().env("PATH", "/usr/bin:/bin").spawn()
    }

    /// Ends the box and all that is in it. Returns the limit it reached.
    pub async fn end(&mut self) -> io::Result<Option<Limit>> {
        let ending = timeout(END_TIME, async {
            fs::write(group("box/cgroup.kill"), "1").await?;
            while !fs::read_to_string(group("box/cgroup.events"))
                .await?
                .contains("populated 0")
            {
                sleep(Duration::from_millis(5)).await;
            }
            // gVisor's own notes about it. There are none if it never started.
            let mut delete = Command::new(&self.config.runsc);
            delete.args(self.runsc()).args(["delete", "-force"]);
            let delete = delete.arg(self.name()).stdin(Stdio::null());
            delete.stdout(Stdio::null()).stderr(Stdio::null());
            delete.kill_on_drop(true).status().await?;
            // They are missing if it was given up before it got there.
            for file in [self.config.state.join("config.json"), self.note()] {
                match fs::remove_file(file).await {
                    Err(error) if error.kind() != ErrorKind::NotFound => return Err(error),
                    _ => {}
                }
            }
            Ok(())
        });
        ending.await??;
        let before = self.reached;
        self.reached = self.count_limits().await?;
        Ok(if self.reached[0] > before[0] {
            Some(Limit::Memory)
        } else if self.reached[1] > before[1] {
            Some(Limit::Processes)
        } else {
            None
        })
    }

    /// Whether gVisor made the box. Else its exit code is not that of the program.
    pub async fn has_started(&self) -> bool {
        fs::try_exists(self.note()).await.unwrap_or(false)
    }

    /// gVisor writes it once there is a box.
    fn note(&self) -> PathBuf {
        self.config.state.join("started")
    }

    fn name(&self) -> String {
        format!("box-{}", self.boxes)
    }

    fn runsc(&self) -> [String; 1] {
        [format!(
            "--root={}",
            self.config.state.join("runsc").display()
        )]
    }

    async fn count_limits(&self) -> io::Result<[u64; 2]> {
        let count = async |file: &str, name: &str| -> io::Result<u64> {
            let events = fs::read_to_string(group("box").join(file)).await?;
            let mut lines = events.lines().filter_map(|line| line.split_once(' '));
            let found = lines.find(|(event, _)| *event == name);
            Ok(found.and_then(|(_, count)| count.parse().ok()).unwrap_or(0))
        };
        Ok([
            count("memory.events", "oom_kill").await?,
            count("pids.events", "max").await?,
        ])
    }

    /// The box as an OCI runtime takes it.
    fn spec(&self, role: Role, program: &[&str]) -> Value {
        let (user, rights) = match role {
            Role::User => (USER, vec![]),
            Role::Reader => (0, vec!["CAP_DAC_READ_SEARCH"]),
        };
        let own = ["pid", "network", "ipc", "uts", "mount"].map(|kind| json!({ "type": kind }));
        let empty =
            |place: &str, kind: &str| json!({ "destination": place, "type": kind, "source": kind });
        json!({
            "ociVersion": "1.0.0",
            "hostname": "computer",
            "root": { "path": self.config.root, "readonly": true },
            "process": {
                "user": { "uid": user, "gid": user },
                "args": program,
                "cwd": "/workspace",
                "env": [
                    "PATH=/usr/local/bin:/usr/bin:/bin",
                    "HOME=/tmp",
                    "LANG=C.UTF-8",
                ],
                "noNewPrivileges": true,
                "capabilities": { "bounding": rights, "effective": rights, "permitted": rights },
            },
            "mounts": [
                empty("/proc", "proc"),
                empty("/dev", "tmpfs"),
                empty("/tmp", "tmpfs"),
                {
                    "destination": "/workspace",
                    "type": "bind",
                    "source": self.config.workspace,
                    "options": ["rbind", "rw", "nosuid", "nodev"],
                },
            ],
            "linux": { "namespaces": own },
        })
    }
}

fn group(name: &str) -> PathBuf {
    Path::new(GROUPS).join(name)
}
