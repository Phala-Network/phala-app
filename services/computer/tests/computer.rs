//! The computer from the outside, as its owner and as strangers see it. The boxes
//! are real; only the chip is a stand-in. `tests/run.sh` runs this: all computers
//! here share one workspace and one group of processes, so one runs at a time.

use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use std::{fs, io};

use aci_protocol::identity::{
    attestation_statement, report_data, report_data_slot, workload_keyset_digest,
};
use axum::{Json, Router, extract::State, routing::post};
use phala_computer::{Chip, Computer, Config};
use reqwest::{Client, Method, RequestBuilder, StatusCode, tls::TlsInfo};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::net::{TcpListener, UnixListener};
use tokio::task::JoinHandle;
use tokio::time::{sleep, timeout};
use tokio_rustls::rustls::server::ParsedCertificate;

const COMPOSE: &str = r#"{"name":"computer"}"#;
const NONCE: &str = "0707070707070707070707070707070707070707070707070707070707070707";

/// The entries that a machine's log got from this program.
type Log = Arc<Mutex<Vec<Value>>>;

/// A stand-in for dstack's guest agent. Its attestation says in plain JSON what a
/// quote would prove.
fn machine(socket: &str) -> Log {
    let log = Log::default();
    let _ = fs::remove_file(socket);
    let listener = UnixListener::bind(socket).unwrap();
    let info = async || Json(json!({ "app_compose": COMPOSE }));
    let attest = async |State(log): State<Log>, Json(question): Json<Value>| {
        let proof = json!({ "report_data": question["report_data"], "log": *log.lock().unwrap() });
        Json(json!({ "attestation": hex::encode(proof.to_string()) }))
    };
    let extend = async |State(log): State<Log>, Json(entry): Json<Value>| {
        log.lock().unwrap().push(entry);
    };
    let agent = Router::new()
        .route("/v1/Info", post(info))
        .route("/v1/Attest", post(attest))
        .route("/stand-in/extend", post(extend))
        .with_state(log.clone());
    tokio::spawn(async move { axum::serve(listener, agent).await });
    log
}

/// Somebody with a secret who talks to a computer.
#[derive(Clone)]
struct Person {
    http: Client,
    address: String,
    secret: String,
}

impl Person {
    fn new(address: &str, secret: &str) -> Self {
        // Whether it is the right computer, the proof says.
        let http = Client::builder()
            .tls_danger_accept_invalid_certs(true)
            .tls_info(true)
            .timeout(Duration::from_secs(60));
        Self {
            http: http.build().unwrap(),
            address: address.into(),
            secret: secret.into(),
        }
    }

    fn ask(&self, method: Method, path: &str) -> RequestBuilder {
        let request = self
            .http
            .request(method, format!("https://{}{path}", self.address));
        request.bearer_auth(&self.secret)
    }

    async fn claim(&self, nonce: &str) -> reqwest::Response {
        let owner = hex::encode(Sha256::digest(&self.secret));
        let claim = json!({ "owner": owner, "nonce": nonce });
        let request = self.http.post(format!("https://{}/v1/claim", self.address));
        request.json(&claim).send().await.unwrap()
    }

    async fn start(&self, command: &str, seconds: u64) -> reqwest::Response {
        let command = json!({ "command": command, "timeout_seconds": seconds });
        let request = self.ask(Method::POST, "/v1/commands").json(&command);
        request.send().await.unwrap()
    }

    /// All output of a command, and its last line.
    async fn run_for(&self, command: &str, seconds: u64) -> (String, Value) {
        let answer = self.start(command, seconds).await;
        assert_eq!(answer.status(), 200);
        let answer = answer.text().await.unwrap();
        let lines = answer.lines().filter(|line| !line.is_empty());
        let mut lines: Vec<Value> = lines
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        let last = lines.pop().unwrap();
        let output = lines.iter().map(|line| line["output"].as_str().unwrap());
        (output.collect(), last)
    }

    async fn run(&self, command: &str) -> String {
        let (output, last) = self.run_for(command, 30).await;
        assert_eq!(last["exit"], 0, "{command}: {output} {last}");
        output
    }

    fn file(&self, method: Method, path: &str) -> RequestBuilder {
        self.ask(method, "/v1/files").query(&[("path", path)])
    }

    async fn read(&self, path: &str) -> (StatusCode, Vec<u8>) {
        let answer = self.file(Method::GET, path).send().await.unwrap();
        (answer.status(), answer.bytes().await.unwrap().into())
    }

    async fn write(&self, path: &str, content: Vec<u8>) -> StatusCode {
        let request = self.file(Method::PUT, path).body(content);
        request.send().await.unwrap().status()
    }

    async fn add(&self, path: &str, content: &str) -> String {
        let request = self.file(Method::POST, path).body(content.to_owned());
        let answer: Value = request.send().await.unwrap().json().await.unwrap();
        answer["path"].as_str().unwrap().to_owned()
    }

    async fn save(&self) -> Vec<u8> {
        let answer = self.ask(Method::GET, "/v1/workspace").send().await.unwrap();
        assert_eq!(answer.status(), 200);
        answer.bytes().await.unwrap().into()
    }

    async fn load(&self, archive: Vec<u8>) -> StatusCode {
        let request = self.ask(Method::PUT, "/v1/workspace").body(archive);
        request.send().await.unwrap().status()
    }
}

/// A new machine with a blank computer.
async fn blank(idle: Duration) -> (String, Log, JoinHandle<()>) {
    blank_with("/opt/gvisor/runsc", idle).await
}

async fn blank_with(runsc: &str, idle: Duration) -> (String, Log, JoinHandle<()>) {
    for entry in fs::read_dir("/workspace").unwrap() {
        let path = entry.unwrap().path();
        if fs::symlink_metadata(&path).unwrap().is_dir() {
            fs::remove_dir_all(path).unwrap();
        } else {
            fs::remove_file(path).unwrap();
        }
    }
    let log = machine("/run/guest.sock");
    let config = Config {
        runsc: runsc.into(),
        root: "/opt/box".into(),
        workspace: "/workspace".into(),
        state: "/run/computer".into(),
        idle,
        blank: idle * 3,
    };
    let chip = Chip::connect("/run/guest.sock").await.unwrap();
    let computer = Computer::start(config, chip).await.unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap().to_string();
    (address, log, tokio::spawn(computer.serve(listener)))
}

async fn owned() -> Person {
    owned_with("/opt/gvisor/runsc").await
}

async fn owned_with(runsc: &str) -> Person {
    let (address, _, _) = blank_with(runsc, Duration::from_secs(60)).await;
    let owner = Person::new(&address, "the owner's secret");
    assert_eq!(owner.claim(NONCE).await.status(), 200);
    owner
}

fn processes_of_boxes() -> String {
    fs::read_to_string("/sys/fs/cgroup/box/cgroup.procs").unwrap()
}

#[tokio::test]
async fn it_has_one_owner_and_proves_it() {
    let (address, log, _) = blank(Duration::from_secs(60)).await;
    let [one, two] = ["one", "two"].map(|secret| Person::new(&address, secret));
    let nobody = one.start("id", 5).await.status();
    assert_eq!(nobody, 401, "a blank computer obeys nobody");
    for nonce in ["", "07", &NONCE.replace('0', "G")] {
        assert_eq!(one.claim(nonce).await.status(), 400);
    }
    assert!(log.lock().unwrap().is_empty(), "none of that made an owner");

    let (first, second) = tokio::join!(one.claim(NONCE), two.claim(NONCE));
    let mut statuses = [first.status().as_u16(), second.status().as_u16()];
    let (owner, stranger, proof) = match statuses {
        [200, _] => (one, two, first),
        _ => (two, one, second),
    };
    statuses.sort_unstable();
    assert_eq!(statuses, [200, 409]);

    // The proof is about the key of this connection, this nonce and this one owner.
    let shown = proof.extensions().get::<TlsInfo>().unwrap();
    let shown = shown.peer_certificate().unwrap().to_vec().into();
    let shown = ParsedCertificate::try_from(&shown).unwrap();
    let shown = hex::encode(Sha256::digest(shown.subject_public_key_info()));
    let proof: Value = proof.json().await.unwrap();
    assert_eq!(
        proof["keyset"]["tls_public_keys"],
        json!([{ "spki_sha256": shown }])
    );
    assert_eq!(proof["app_compose"], COMPOSE);
    let digest = workload_keyset_digest(&proof["keyset"]).unwrap();
    let read = |proof: &Value| -> Value {
        let attestation = hex::decode(proof["attestation"].as_str().unwrap()).unwrap();
        serde_json::from_slice(&attestation).unwrap()
    };
    let about = |nonce| {
        let statement = attestation_statement(&digest, Some(nonce)).unwrap();
        hex::encode(report_data_slot(report_data(&statement)))
    };
    let name = hex::encode(Sha256::digest(&owner.secret));
    let entry = json!([{ "event": "sandbox-owner", "payload": name }]);
    assert_eq!(
        read(&proof),
        json!({ "report_data": about(NONCE), "log": entry })
    );

    // The owner may ask for a newer one, from elsewhere, and stays the only one.
    let again = Person::new(&address, &owner.secret);
    let newer = NONCE.replace('7', "8");
    let proof: Value = again.claim(&newer).await.json().await.unwrap();
    assert_eq!(
        read(&proof),
        json!({ "report_data": about(&newer), "log": entry })
    );
    assert_eq!(again.run("echo here").await, "here\n");

    assert_eq!(stranger.claim(NONCE).await.status(), 409);
    assert_eq!(owner.write("mine", b"private".to_vec()).await, 204);
    for person in [
        stranger,
        Person::new(&address, &name),
        Person::new(&address, ""),
    ] {
        for (method, path) in [
            (Method::POST, "/v1/commands"),
            (Method::GET, "/v1/files?path=mine"),
            (Method::PUT, "/v1/files?path=mine"),
            (Method::POST, "/v1/files?path=mine"),
            (Method::GET, "/v1/workspace"),
            (Method::PUT, "/v1/workspace"),
            (Method::GET, "/v1/claim"),
            (Method::DELETE, "/v1/claim"),
        ] {
            let answer = person.ask(method, path).send().await.unwrap();
            assert_eq!(answer.status(), 401, "{path}");
            assert!(!answer.text().await.unwrap().contains("private"));
        }
    }
    assert_eq!(
        owner.read("mine").await,
        (StatusCode::OK, b"private".to_vec())
    );
}

#[tokio::test]
async fn an_added_file_replaces_none() {
    let owner = owned().await;
    assert_eq!(owner.add("in/a.csv", "first").await, "in/a.csv");
    // The same again is there already.
    assert_eq!(owner.add("in/a.csv", "first").await, "in/a.csv");
    owner.write("in/a.csv", b"worked on".into()).await;
    assert_eq!(owner.add("in/a.csv", "first").await, "in/a (2).csv");
    assert_eq!(owner.add("in/a.csv", "first").await, "in/a (2).csv");
    assert_eq!(owner.add("in/a.csv", "other").await, "in/a (3).csv");
    assert_eq!(owner.read("in/a.csv").await.1, b"worked on");
    assert_eq!(owner.read("in/a (2).csv").await.1, b"first");
    // Whatever else has the name stays too.
    let made = "mkdir -p in/b; ln -s nowhere in/c";
    owner.run(made).await;
    for name in ["b", "c", "-e"] {
        let path = match name {
            "-e" => "in/-e".to_owned(),
            _ => format!("in/{name} (2)"),
        };
        assert_eq!(owner.add(&format!("in/{name}"), "x").await, path);
    }
    let long = format!("{}.pdf", "\u{957f}".repeat(83));
    owner.add(&long, "x").await;
    let shorter = format!("{} (2).pdf", "\u{957f}".repeat(82));
    assert_eq!(owner.add(&long, "y").await, shorter);
    let seen = owner
        .run("ls -A in | wc -l; stat -c %a 'in/a (2).csv'")
        .await;
    assert_eq!(seen, "8\n644\n");
    // Nothing goes through a link: it could lead out of what is saved.
    let made =
        "ln -s /tmp out; ln -s in inside; echo x > file; mkdir -m 555 closed; ln -s loop loop";
    owner.run(made).await;
    for name in ["out", "inside", "file", "closed", "loop"] {
        for _ in 0..2 {
            let path = owner.add(&format!("{name}/a"), "x").await;
            assert_eq!(path, format!("{name} (2)/a"));
            assert_eq!(owner.read(&path).await.1, b"x");
        }
    }
    assert_eq!(
        owner.run("ls -A in | wc -l; cat file; ls closed").await,
        "8\nx\n"
    );
    // Nor does the search for a free name go on for good.
    let refused = owner.file(Method::POST, "./in/a").body("x");
    assert_eq!(refused.send().await.unwrap().status(), 422);
}

#[tokio::test]
async fn a_box_reaches_nothing_but_its_files() {
    let owner = owned().await;
    fs::write("/run/outside", "supervisor").unwrap();
    fs::set_permissions("/run/outside", fs::Permissions::from_mode(0o666)).unwrap();
    let seen = owner
        .run(
            r#"id -u; grep -E 'CapEff|CapBnd|NoNewPrivs' /proc/self/status
            ls /run /var/run /sys/class/net 2>&1 | grep -E 'sock|outside|computer|eth'
            touch /x /usr/x /etc/x 2>&1 | grep -cE 'Read-only|denied'; grep -c '^[^ ]* / [^ ]* ro' /proc/mounts; ls /opt | wc -l; env"#,
        )
        .await;
    assert!(seen.starts_with("1000\n"), "{seen}");
    for line in [
        "CapEff:\t0000000000000000\n",
        "CapBnd:\t0000000000000000\n",
        "NoNewPrivs:\t1\n",
    ] {
        assert!(seen.contains(line), "{seen}");
    }
    assert!(
        !seen.contains("sock") && !seen.contains("outside"),
        "{seen}"
    );
    assert!(
        seen.contains("\n3\n1\n0\n"),
        "a writable system folder, or more in /opt: {seen}"
    );
    assert!(!seen.contains("secret"), "{seen}");
    let connect = |place: &str| {
        format!(
            r#"python3 -c 'import socket; socket.create_connection({place}, 3)' 2>&1 | tail -1"#
        )
    };
    let own = owner.address.rsplit_once(':').unwrap().1.to_owned();
    for place in [
        r#"("1.1.1.1", 443)"#,
        r#"("169.254.169.254", 80)"#,
        &format!(r#"("127.0.0.1", {own})"#),
    ] {
        let said = owner.run(&connect(place)).await;
        assert!(said.contains("Error"), "{place}: {said}");
    }

    // Links and paths that lead out end in the box.
    owner
        .run("ln -s /run/outside link; ln -s /run dir; ln -s /run/planted new")
        .await;
    for path in ["link", "/run/outside", "../run/outside", "dir/outside"] {
        let (status, content) = owner.read(path).await;
        assert_eq!(status, 422, "{path}: {}", String::from_utf8_lossy(&content));
    }
    for path in ["link", "new", "../run/planted", "dir/planted"] {
        assert_eq!(owner.write(path, b"box".to_vec()).await, 422, "{path}");
    }
    let archive = python(
        r#"import io,sys,tarfile
t=tarfile.open(fileobj=sys.stdout.buffer,mode="w:gz")
def add(name,**k):
    i=tarfile.TarInfo(name)
    for a,b in k.items(): setattr(i,a,b)
    i.size=0 if k else 3; t.addfile(i,None if k else io.BytesIO(b"box"))
add("../../run/planted"); add("/run/planted"); add("d",type=tarfile.SYMTYPE,linkname="/run"); add("d/planted"); add("d/outside")
t.close()"#,
    );
    owner.run("rm -r link dir new").await;
    assert_ne!(owner.load(archive).await, 409, "it was unpacked");
    assert_eq!(fs::read("/run/outside").unwrap(), b"supervisor");
    assert!(!Path::new("/run/planted").exists());
}

/// Runs Python here, in the computer's own system folder, and returns its output.
fn python(script: &str) -> Vec<u8> {
    let output = std::process::Command::new("chroot")
        .args(["/opt/box", "python3", "-c", script])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    output.stdout
}

#[tokio::test]
async fn a_command_that_takes_too_much_ends_alone() {
    let owner = owned().await;
    owner.run("echo kept > file").await;
    for (command, by) in [
        (r#"python3 -c 'b = bytearray(3300 << 20)'"#, "memory"),
        ("bomb() { bomb | bomb & }; bomb; sleep 20", "processes"),
        ("yes", "output"),
        ("exec >&- 2>&-; sleep 20", "time"),
        ("echo begun; sleep 20", "time"),
    ] {
        let seconds = if by == "time" { 1 } else { 15 };
        let (output, last) = owner.run_for(command, seconds).await;
        assert_eq!(
            last["killed"],
            by,
            "{command}: {last} {}",
            &output[..output.len().min(500)]
        );
        assert_eq!(processes_of_boxes(), "", "{command}");
        assert_eq!(owner.run("cat file").await, "kept\n", "after {command}");
    }
    // A full folder is the command's own problem.
    let (output, last) = owner.run_for("head -c 1100M /dev/zero > big", 30).await;
    assert_eq!(last["exit"], 1, "{output} {last}");
    assert!(output.contains("No space left"), "{output}");
    assert_eq!(owner.write("more", vec![1; 1000]).await, 422);
    assert_eq!(owner.run("rm big; cat file").await, "kept\n");
}

#[tokio::test]
async fn nothing_is_left_of_a_command_that_is_over() {
    let owner = owned().await;
    // Its reader leaves.
    let mut answer = owner
        .start("echo x >> runs; echo begun; sleep 2; echo late > late", 30)
        .await;
    assert_eq!(
        answer.chunk().await.unwrap().unwrap(),
        "{\"output\":\"begun\\n\"}\n"
    );
    assert_ne!(processes_of_boxes(), "");
    drop(answer);
    let left = Instant::now();
    while !processes_of_boxes().is_empty() {
        assert!(left.elapsed() < Duration::from_secs(1), "it still runs");
        sleep(Duration::from_millis(10)).await;
    }
    // It leaves something behind on purpose.
    owner
        .run("(setsid nohup sh -c 'sleep 2; echo late > late' &) > /dev/null 2>&1; echo > /tmp/x")
        .await;
    assert_eq!(processes_of_boxes(), "");
    sleep(Duration::from_millis(2500)).await;
    assert_eq!(owner.run("ls /tmp; ls; cat runs").await, "runs\nx\n");

    // Who waits for their turn and leaves gets none.
    let first = tokio::spawn({
        let owner = owner.clone();
        async move { owner.run("sleep 1").await }
    });
    sleep(Duration::from_millis(300)).await;
    let waits = timeout(Duration::from_millis(200), owner.run("echo x >> runs")).await;
    assert!(waits.is_err());
    first.await.unwrap();
    assert_eq!(owner.run("cat runs").await, "x\n");
}

#[tokio::test]
async fn a_workbook_leaves_with_its_totals_and_formatting() {
    let owner = owned().await;
    owner
        .run(
            r#"python3 - <<'PY'
from openpyxl import Workbook
from openpyxl.chart import BarChart, Reference
from openpyxl.formatting.rule import ColorScaleRule

book = Workbook()
sheet = book.active
sheet.title = "Sales"
sheet.column_dimensions["A"].width = 24
for value in (1200, 950, 1410, "=SUM(A1:A3)"):
    sheet.append([value])
sheet["A4"].number_format = "$#,##0.00"
sheet.conditional_formatting.add("A1:A3", ColorScaleRule(
    start_type="min", start_color="FF0000", end_type="max", end_color="00FF00"))
chart = BarChart()
chart.add_data(Reference(sheet, min_col=1, min_row=1, max_row=3))
sheet.add_chart(chart, "C1")
book.save("before.xlsx")
sheet["A4"] = "=1/0"
book.save("broken.xlsx")
PY"#,
        )
        .await;
    let (_, original) = owner.read("before.xlsx").await;
    assert_eq!(owner.write("sales.xlsx", original.clone()).await, 204);
    let recalc = "python3 /usr/local/share/xlsx/recalc.py";
    // No time to start LibreOffice. The workbook must stay byte for byte.
    let (_, last) = owner.run_for(&format!("{recalc} sales.xlsx 0"), 10).await;
    assert_eq!(last["exit"], 1);
    assert_eq!(owner.read("sales.xlsx").await.1, original);

    let report = owner.run(&format!("{recalc} sales.xlsx")).await;
    assert_eq!(
        serde_json::from_str::<Value>(&report).unwrap()["status"],
        "success"
    );
    let (status, file) = owner.read("sales.xlsx").await;
    assert_eq!(status, 200);
    assert_eq!(owner.write("received.xlsx", file).await, 204);
    owner
        .run(
            r#"python3 - <<'PY'
from zipfile import ZipFile
from openpyxl import load_workbook

assert load_workbook("received.xlsx", data_only=True).active["A4"].value == 3560
with ZipFile("before.xlsx") as before, ZipFile("received.xlsx") as after:
    assert before.namelist() == after.namelist()
    for name in before.namelist():
        expected = before.read(name)
        if name == "xl/worksheets/sheet1.xml":
            expected = expected.replace(b"<v></v>", b"<v>3560</v>")
        assert after.read(name) == expected, name
PY"#,
        )
        .await;

    let report = owner.run(&format!("{recalc} broken.xlsx")).await;
    let report: Value = serde_json::from_str(&report).unwrap();
    assert_eq!(
        report["error_summary"]["#DIV/0!"]["locations"],
        json!(["Sales!A4"])
    );
}

#[tokio::test]
async fn output_and_files_arrive_as_they_are() {
    let owner = owned().await;
    let (output, last) = owner
        .run_for(
            "echo 'ü€😀'; echo problem >&2; printf 'end\\0\\xff'; exit 7",
            10,
        )
        .await;
    assert_eq!(output, "ü€😀\nproblem\nend\0\u{fffd}");
    assert_eq!(last["exit"], 7);
    let (output, _) = owner
        .run_for("for i in $(seq 100000); do echo ü$i; done", 30)
        .await;
    assert_eq!(output.lines().count(), 100_000);
    assert!(
        output
            .lines()
            .zip(1..)
            .all(|(line, i)| line == format!("ü{i}"))
    );

    let content: Vec<u8> = (0..10 << 20).map(|i: u32| (i % 251) as u8).collect();
    for path in ["-n", "new folder/ü'$(id).bin", "/workspace/a", "line\n"] {
        assert_eq!(owner.write(path, content.clone()).await, 204, "{path}");
        let (status, read) = owner.read(path).await;
        assert!(status == 200 && read == content, "{path}: {status}");
    }
    let mut larger = content;
    larger.push(0);
    assert_eq!(owner.write("b", larger).await, 413);
    owner
        .run("head -c 10485761 /dev/zero > larger; mkfifo pipe")
        .await;
    assert_eq!(owner.read("larger").await.0, 413);
    for path in ["new folder", "missing", "pipe", "/dev/zero"] {
        assert_eq!(owner.read(path).await.0, 422, "{path}");
    }
    assert_eq!(owner.write("new folder", vec![1]).await, 422);
    // One takes the place of another in one step: without room the old one stays.
    owner
        .run(
            "echo old > kept; chmod 700 kept; ln -s kept link; head -c 1070000000 /dev/zero > full || true",
        )
        .await;
    assert_eq!(owner.write("link", vec![1; 9 << 20]).await, 422);
    assert_eq!(
        owner.run("cat kept; rm full; ! ls -A | grep new-").await,
        "old\n"
    );
    assert_eq!(owner.write("link", b"new".into()).await, 204);
    assert_eq!(
        owner.run("cat kept; stat -c %a kept; readlink link").await,
        "new700\nkept\n"
    );
    for path in ["", "a\0b"] {
        assert_eq!(owner.read(path).await.0, 400);
    }
}

#[tokio::test]
async fn saved_files_come_back_on_another_computer() {
    let owner = owned().await;
    owner
        .run(
            "mkdir -p a/b empty; echo one > a/b/one; echo run > a/run; chmod 750 a/run; ln -s b/one a/link
             ln a/run hard; echo closed > closed; chmod 0 closed; mkdir shut; echo in > shut/in; chmod 0 shut
             python3 -c 'open(\"sparse\",\"wb\").truncate(200<<20)'; git init -q r; chmod 0 /workspace",
        )
        .await;
    let list = r#"find . -printf '%M %n %s %p -> %l\n' 2>/dev/null | grep -v ' \./r/\| \. ' | sort -k4; cat a/link; git -C r status -s"#;
    let before = owner.run(list).await;
    assert!(
        before.contains("---------- 1 7 ./closed") && before.contains("d--------- "),
        "{before}"
    );
    let archive = owner.save().await;
    assert!(archive.len() < 1 << 20, "{}", archive.len());
    assert_eq!(owner.load(archive.clone()).await, 409);
    assert_eq!(
        owner
            .ask(Method::DELETE, "/v1/claim")
            .send()
            .await
            .unwrap()
            .status(),
        204
    );

    let owner = owned().await;
    assert_eq!(owner.run("ls").await, "");
    assert_eq!(owner.load(archive.clone()).await, 204);
    assert_eq!(owner.run(list).await, before);
    assert_eq!(
        owner.run("chmod 700 closed shut; cat closed shut/in").await,
        "closed\nin\n"
    );

    // Half of the files must never pass for all of them.
    let (address, _, served) = blank(Duration::from_secs(60)).await;
    let owner = Person::new(&address, "secret");
    owner.claim(NONCE).await;
    assert_eq!(owner.load(archive[..archive.len() / 2].to_vec()).await, 422);
    timeout(Duration::from_secs(5), served)
        .await
        .unwrap()
        .unwrap();
}

/// Commands and saves that are left at any moment, also before they have begun.
#[tokio::test]
async fn whoever_leaves_early_keeps_the_computer() {
    let owner = owned().await;
    owner.run("head -c 60M /dev/urandom > large").await;
    for round in 0..60 {
        let moment = Duration::from_micros([0, 300, 1500, 4000][round % 4]);
        let mut left = owner.start("echo hi", 5).await;
        let _ = timeout(moment, left.chunk()).await;
        drop(left);
        let kept = owner.run("ls").await;
        assert_eq!(kept, "large\n", "after round {round}");
    }
    let mut save = owner
        .ask(Method::GET, "/v1/workspace")
        .send()
        .await
        .unwrap();
    save.chunk().await.unwrap().unwrap();
    drop(save);
    let left = Instant::now();
    owner.run("true").await;
    assert!(left.elapsed() < Duration::from_secs(5));
}

#[tokio::test]
async fn a_box_that_never_was_is_no_result() {
    let owner = owned_with("/bin/false").await;
    let answer = owner.start("echo hi", 5).await;
    assert!(answer.bytes().await.is_err());
    assert_eq!(owner.write("file", vec![1]).await, 500);
}

#[tokio::test]
async fn it_ends_when_its_owner_is_done_or_gone() {
    let (address, _, served) = blank(Duration::from_secs(1)).await;
    let owner = Person::new(&address, "secret");
    sleep(Duration::from_millis(1500)).await;
    assert!(!served.is_finished(), "a blank computer waits");
    owner.claim(NONCE).await;
    owner.run("sleep 2").await;
    assert!(!served.is_finished(), "it ended while it worked");
    for _ in 0..4 {
        sleep(Duration::from_millis(500)).await;
        let woken = owner.ask(Method::GET, "/v1/claim").send().await.unwrap();
        assert_eq!(woken.status(), 204);
    }
    // Whoever knows the owner's name cannot keep it awake.
    let named = tokio::spawn(async move {
        loop {
            owner.claim(NONCE).await;
            sleep(Duration::from_millis(100)).await;
        }
    });
    timeout(Duration::from_secs(3), served)
        .await
        .unwrap()
        .unwrap();
    named.abort();

    let (address, _, served) = blank(Duration::from_secs(60)).await;
    let owner = Person::new(&address, "secret");
    owner.claim(NONCE).await;
    let running = owner.start("echo begun; sleep 30", 40).await;
    owner.ask(Method::DELETE, "/v1/claim").send().await.unwrap();
    timeout(Duration::from_secs(5), served)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(processes_of_boxes(), "");
    drop(running);

    // One that nobody takes ends too, only later.
    let (_, _, served) = blank(Duration::from_secs(1)).await;
    timeout(Duration::from_secs(5), served)
        .await
        .unwrap()
        .unwrap();
}

/// The disk of this container cannot be written to at all, so what is left is the
/// log and the folders in memory.
#[tokio::test]
async fn the_program_writes_nothing_of_its_owner_down() {
    const MARK: &str = "marker-4711";
    assert_eq!(
        fs::write("/opt/x", "").unwrap_err().kind(),
        io::ErrorKind::ReadOnlyFilesystem
    );
    machine("/var/run/dstack.sock");
    let mut program = std::process::Command::new(env!("CARGO_BIN_EXE_phala-computer"));
    let program = program
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let owner = Person::new("127.0.0.1:8443", MARK);
    let listens = async {
        while tokio::net::TcpStream::connect(&owner.address)
            .await
            .is_err()
        {
            sleep(Duration::from_millis(20)).await;
        }
    };
    timeout(Duration::from_secs(10), listens).await.unwrap();
    assert_eq!(owner.claim(NONCE).await.status(), 200);
    owner
        .run(&format!("echo {MARK} | tee /workspace/{MARK} /tmp/{MARK}"))
        .await;
    owner.run_for(&format!("echo {MARK}; sleep 9"), 1).await;
    assert_eq!(owner.write(&format!("{MARK}/"), MARK.into()).await, 422);
    assert_eq!(owner.read(&format!("no-{MARK}")).await.0, 422);
    assert_eq!(owner.load(MARK.into()).await, 409);
    assert!(owner.save().await.len() > 100);
    let left = std::process::Command::new("grep")
        .args(["-rl", MARK, "/run", "/tmp"])
        .output();
    assert_eq!(String::from_utf8_lossy(&left.unwrap().stdout), "");
    owner.ask(Method::DELETE, "/v1/claim").send().await.unwrap();
    let ended = tokio::task::spawn_blocking(|| program.wait_with_output())
        .await
        .unwrap()
        .unwrap();
    let log = String::from_utf8_lossy(&[ended.stdout, ended.stderr].concat()).into_owned();
    // There is no machine to switch off here, and it says so.
    assert!(log.contains("this computer ended"), "{log}");
    assert!(!log.contains(MARK), "{log}");
}
