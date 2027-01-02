//! The user's computer in a run. The computers here are stand-ins that prove
//! themselves like real ones, but for the hardware's signature.

use chat_service::{ComputerConfig, GatewayRelease, QuoteCheck};
use common::computer::{Computer, Fault};

use crate::*;

fn with_computers(config: &mut Config) {
    with_release(config, "computer");
}

pub fn with_release(config: &mut Config, program: &str) {
    config.computer = Some(ComputerConfig {
        release: GatewayRelease::parse(&Computer::measurements_of(program)).unwrap(),
        quotes: QuoteCheck::Unsigned,
    });
    config.timing.computer_within = Duration::from_secs(1);
}

async fn setup(pool: &PgPool) -> (Upstream, Instance, Device, Files) {
    let upstream = upstream().await;
    let home = Instance::start_with(&upstream, pool, with_computers).await;
    let device = Device::new(home.address, "redpill", "sk-alice").await;
    device.make_vault().await;
    let files = Files::new(&device).await;
    (upstream, home, device, files)
}

async fn add(pool: &PgPool, fault: Fault) -> Computer {
    let computer = Computer::blank(fault).await;
    sqlx::query("insert into computers (address) values ($1)")
        .bind(computer.address.to_string())
        .execute(pool)
        .await
        .unwrap();
    computer
}

/// The entry of the user's computer in their storage.
pub struct Files(ChatOnDevice);

impl Files {
    pub async fn new(device: &Device) -> Self {
        Self(ChatOnDevice::made(device).await)
    }

    /// A run in a new chat, whose model carries these steps out.
    fn run(&self, device: &Device, steps: &Value) -> (ChatOnDevice, Uuid, Uuid, Value) {
        let chat = ChatOnDevice::new(device);
        let (run, reply, mut start) = chat.first_run("worker", &steps.to_string());
        start["title"] = false.into();
        start["computer"] =
            json!({ "chat_id": self.0.id, "key": BASE64.encode(self.0.key), "files": [] });
        (chat, run, reply, start)
    }

    /// The same, started.
    pub async fn start(&self, device: &Device, steps: &Value) -> (ChatOnDevice, Uuid, Uuid) {
        let (chat, run, reply, start) = self.run(device, steps);
        assert_eq!(device.put_run(run, &start).await.status, 201);
        (chat, run, reply)
    }

    /// The same until its end. Returns the reply.
    pub async fn work(&self, device: &Device, steps: &Value) -> Value {
        let (chat, run, reply) = self.start(device, steps).await;
        assert_eq!(device.ended(run).await["state"], "done");
        chat.read(device, reply).await
    }

    async fn head(&self, device: &Device) -> Value {
        self.0.read(device, self.0.id).await
    }

    /// Stores what the message of this run brings, and names it in its start.
    async fn attach(
        &self,
        device: &Device,
        run: Uuid,
        start: &mut Value,
        name: &str,
        content: &[u8],
    ) {
        let id = Uuid::new_v4();
        let sealed = self.0.seal_blob(id, content);
        let path = format!("/v1/runs/{run}/files/{id}");
        assert_eq!(device.send("PUT", &path, &sealed).await.status, 204);
        let files = &mut start["computer"]["files"];
        match files.as_array_mut() {
            Some(files) => files.push(json!({ "id": id, "name": name })),
            None => *files = json!([{ "id": id, "name": name }]),
        }
    }
}

pub fn command(command: &str) -> Value {
    json!(["run_command", { "command": command }])
}

fn tools(reply: &Value) -> Vec<Value> {
    let parts = reply["parts"].as_array().unwrap().iter();
    parts
        .filter(|part| part["type"] == "tool")
        .cloned()
        .collect()
}

/// How each step ended: its error, or the text it wrote.
pub fn outcomes(reply: &Value) -> Vec<String> {
    let outcome = |part: Value| match (&part["error"], &part["output"]["text"]) {
        (Value::String(error), _) => error.clone(),
        (_, Value::String(text)) => text.clone(),
        _ => part["state"].as_str().unwrap().to_owned(),
    };
    tools(reply).into_iter().map(outcome).collect()
}

/// How many computers are known, and how many of them somebody has.
async fn known(pool: &PgPool) -> (i64, i64) {
    sqlx::query_as("select count(*), count(vault_id) from computers")
        .fetch_one(pool)
        .await
        .unwrap()
}

/// The blobs of this chat, as they are stored.
async fn blobs(pool: &PgPool, chat: &ChatOnDevice) -> Vec<Uuid> {
    sqlx::query_scalar("select id from blobs where chat_id = $1 and not erased order by id")
        .bind(chat.id)
        .fetch_all(pool)
        .await
        .unwrap()
}

fn ids(list: &Value) -> Vec<Uuid> {
    let mut ids: Vec<Uuid> = serde_json::from_value(list.clone()).unwrap();
    ids.sort_unstable();
    ids
}

#[sqlx::test(migrations = false)]
async fn a_model_works_while_nobody_listens(pool: PgPool) {
    let logged = logged();
    let (upstream, _home, device, files) = setup(&pool).await;
    let features = device.get("/v1/features").await.json().await;
    assert_eq!(features["workspace"]["maxFileBytes"], 10 << 20);
    let first = add(&pool, Fault::None).await;

    let steps = json!([
        ["write_file", { "path": "report", "content": "planted report" }],
        command("cat report"),
        command("cat uploads/an"),
        ["give_file", { "path": "report" }],
        command("missing"),
    ]);
    let (chat, run, reply, mut start) = files.run(&device, &steps);
    files
        .attach(&device, run, &mut start, "an", b"planted upload")
        .await;
    assert_eq!(device.put_run(run, &start).await.status, 201);
    // The page is closed after the first step.
    let mut events = device.follow(run, 0).await;
    while events.event().await.unwrap()["event"]["type"] != "tool" {}
    drop(events);
    assert_eq!(device.ended(run).await["state"], "done");

    let reply = chat.read(&device, reply).await;
    let parts = tools(&reply);
    assert_eq!(parts.len(), 5);
    assert_eq!(parts[0]["callId"], "step-0");
    assert_eq!(parts[0]["input"]["content"], "planted report");
    assert_eq!(
        parts[1],
        json!({
            "type": "tool", "callId": "step-1", "name": "run_command", "state": "output-available",
            "input": { "command": "cat report", "timeout_seconds": 120 },
            "output": { "text": "planted report", "exit": 0 },
        })
    );
    assert_eq!(parts[2]["output"]["text"], "planted upload");
    assert_eq!(parts[4]["output"]["exit"], 127);
    assert!(text_of(&reply).ends_with(&words(5)));
    assert!(reply.get("unsavedFiles").is_none());
    let responses = reply["responses"].as_array().unwrap();
    assert!(responses.len() == 6 && responses.iter().all(|one| one["receipt"].is_object()));

    // The file is the chat's, under the chat's key.
    let file = &parts[3]["output"]["file"];
    assert_eq!(
        (&file["name"], &file["size"]),
        (&json!("report"), &json!(14))
    );
    let given: Uuid = file["blob"].as_str().unwrap().parse().unwrap();
    let path = format!("{}/blobs/{given}", chat.path());
    let sealed = device.get(&path).await.bytes().await;
    assert_eq!(chat.open_blob(given, &sealed), b"planted report");

    // The model reads what the steps gave.
    {
        let calls = upstream.calls.lock().unwrap();
        let last = calls.replies.last().unwrap();
        let messages = last["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 1 + 5 * 2);
        assert_eq!(messages[4]["content"], "Exit code 0.\nplanted report");
        assert_eq!(
            messages[3]["tool_calls"][0]["function"]["name"],
            "run_command"
        );
        assert_eq!(last["tools"].as_array().unwrap().len(), 4);
    }

    // What was attached is saved with the files, and nowhere else.
    assert_eq!(run_files(&pool).await, 0);
    assert_eq!(first.file("uploads/an").unwrap(), b"planted upload");
    let head = files.head(&device).await;
    assert_eq!(head["kind"], "computer");
    assert!(head.get("pending").is_none());
    assert_eq!(blobs(&pool, &files.0).await, ids(&head["files"]["pieces"]));

    // Another machine has the same files later, in another chat.
    let known = first.inside.lock().unwrap().files.clone();
    first.destroy();
    let second = add(&pool, Fault::None).await;
    let again = files.work(&device, &json!([command("cat report")])).await;
    assert_eq!(outcomes(&again), ["planted report"]);
    assert_eq!(second.inside.lock().unwrap().files, known);

    // Nothing of all this is anywhere to read.
    let mut stored = String::new();
    for table in [
        "chats",
        "records",
        "blobs",
        "runs",
        "run_files",
        "computers",
    ] {
        let rows: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "select t::text from {table} t"
        )))
        .fetch_all(&pool)
        .await
        .unwrap();
        stored += &rows.concat();
    }
    let mark = "planted ";
    assert!(!stored.contains(mark) && !stored.contains(&hex::encode(mark)));
    let logged = String::from_utf8_lossy(&logged.0.lock().unwrap()).into_owned();
    for mark in ["planted report", "planted upload", "cat report"] {
        assert!(!logged.contains(mark), "{mark}");
    }
}

#[sqlx::test(migrations = false)]
async fn a_computer_that_proves_something_else_gets_nothing(pool: PgPool) {
    let (_upstream, _home, device, files) = setup(&pool).await;
    let mut refused = Vec::new();
    for fault in [
        Fault::OtherRelease,
        Fault::EditedLog,
        Fault::NoOwner,
        Fault::OtherOwner,
        Fault::TwoOwners,
        Fault::OtherEntry,
        Fault::OldNonce,
        Fault::OtherKey,
        Fault::Expired,
    ] {
        let computer = add(&pool, fault).await;
        let reply = files.work(&device, &json!([command("say secret")])).await;
        assert_eq!(outcomes(&reply), ["noneFree"], "{fault:?}");
        assert!(text_of(&reply).ends_with(&words(5)));
        let inside = computer.inside.lock().unwrap();
        assert_eq!(inside.heard, ["GET /", "POST /v1/claim"], "{fault:?}");
        assert!(!inside.knows_secret, "{fault:?}");
        drop(inside);
        refused.push(computer);
    }
    assert_eq!(known(&pool).await, (0, 0));
    // A good one after a bad one is found in the same step.
    add(&pool, Fault::TwoOwners).await;
    add(&pool, Fault::None).await;
    let reply = files.work(&device, &json!([command("say hello")])).await;
    assert_eq!(outcomes(&reply), ["hello"]);
}

#[sqlx::test(migrations = false)]
async fn a_command_runs_at_most_once_and_ends_with_its_run(pool: PgPool) {
    let (_upstream, _home, device, files) = setup(&pool).await;
    let computer = add(&pool, Fault::None).await;
    let (chat, run, reply) = files
        .start(&device, &json!([command("put a kept"), command("hang")]))
        .await;
    until("the command runs", || computer.heard("hang") == 1).await;
    // The step was stored before it was sent.
    let stored = chat.read(&device, reply).await;
    assert_eq!(tools(&stored)[1]["input"]["command"], "hang");
    assert_eq!(device.cancel(run).await.json().await["state"], "stopped");
    until("the command is killed", || {
        computer.inside.lock().unwrap().killed == 1
    })
    .await;
    let stopped = chat.read(&device, reply).await;
    assert_eq!(tools(&stopped)[1]["state"], "input-available");
    assert!(files.head(&device).await["files"]["pieces"][0].is_string());

    // The connection breaks: the model is told, and may only write from there on.
    let steps = json!([command("cut"), command("say more")]);
    let reply = files.work(&device, &steps).await;
    assert_eq!(outcomes(&reply), ["lost"]);
    assert!(text_of(&reply).ends_with(&words(5)));
    assert_eq!(computer.heard("cut"), 1);
    assert_eq!(computer.heard("say more"), 0);
}

#[sqlx::test(migrations = false)]
async fn what_goes_wrong_in_a_step_is_told_and_the_run_goes_on(pool: PgPool) {
    let (upstream, _home, device, files) = setup(&pool).await;
    let computer = add(&pool, Fault::None).await;
    let long = "x".repeat(20_000);
    // Its end would fit, where a piece in the middle did not.
    let too_long = "x".repeat(72_000);
    let whole = json!({ "path": "longer", "content": too_long }).to_string();
    let too_long = &too_long[(whole.len() - 2) % 7..];
    let steps = json!([
        command("flood"),
        command("burn"),
        ["give_file", { "path": "missing" }],
        command("fill large 10485760"),
        ["give_file", { "path": "large" }],
        ["write_file", { "path": "long", "content": long }],
        ["write_file", { "path": "longer", "content": too_long }],
        ["run_command", "{\"command\": "],
        ["unknown", { "command": "say no" }],
    ]);
    let reply = files.work(&device, &steps).await;
    let parts = tools(&reply);
    let errors: Vec<_> = parts.iter().map(|part| part["error"].as_str()).collect();
    let invalid = Some("invalid");
    assert_eq!(
        errors,
        [
            None,
            None,
            Some("refused"),
            None,
            Some("tooLarge"),
            None,
            invalid,
            invalid,
            invalid
        ]
    );
    assert_eq!(parts[1]["output"]["killed"], "memory");
    assert_eq!(parts[2]["output"]["text"], "missing: no such file");
    assert_eq!(parts[5]["shortened"], true);
    assert!(parts[5]["input"]["content"].as_str().unwrap().len() < 4096);
    assert_eq!(computer.file("long").unwrap().len(), 20_000);
    assert!(computer.file("longer").is_none());

    // Of a long output, followers and the reply get the beginning in small pieces,
    // and the model gets both ends.
    let shown = &parts[0]["output"];
    let text = shown["text"].as_str().unwrap();
    let as_json = json!(text).to_string().len() - 2;
    assert!((4080..=4096).contains(&as_json), "{as_json}");
    assert_eq!(shown["length"], 200 * (6 + 1 + 2 + 500));
    let calls = upstream.calls.lock().unwrap();
    let told = calls.replies[1]["messages"][2]["content"].as_str().unwrap();
    assert!(told.starts_with("Exit code 0.\n000000"));
    assert!(told.contains("bytes left out]") && told.contains("000199"));
    assert!((16_300..16_500).contains(&told.len()), "{}", told.len());
}

#[sqlx::test(migrations = false)]
async fn a_part_of_a_file_is_changed_and_the_rest_stays(pool: PgPool) {
    let (upstream, _home, device, files) = setup(&pool).await;
    let computer = add(&pool, Fault::None).await;
    let edit = |path: &str, old: &str, new: &str| json!(["edit_file", { "path": path, "old_string": old, "new_string": new }]);
    let mut everywhere = edit("a", "one", "1");
    everywhere[1]["replace_all"] = true.into();
    let steps = json!([
        command("put a one two one"),
        edit("a", "two", "zwei é"),
        edit("a", "one", "1"),
        edit("a", "three", "3"),
        edit("a", "zwei", "zwei"),
        edit("missing", "a", "b"),
        everywhere,
        command("fill large 1048577"),
        edit("large", "x", "y"),
        command("fill wide 1048576"),
        ["edit_file", { "path": "wide", "old_string": "x", "new_string": "y".repeat(50_000), "replace_all": true }],
    ]);
    let (chat, run, reply, start) = files.run(&device, &steps);
    assert_eq!(device.put_run(run, &start).await.status, 201);
    assert_eq!(device.ended(run).await["state"], "done");
    let reply = chat.read(&device, reply).await;
    let went = outcomes(&reply);
    let (done, refused) = ("output-available", "refused");
    assert_eq!(tools(&reply)[6]["output"]["places"], 2);
    assert_eq!(went[1..7], [done, refused, refused, refused, refused, done]);
    assert_eq!((&*went[8], &*went[10]), (refused, refused));
    assert_eq!(computer.file("a").unwrap(), "1 zwei é 1".as_bytes());
    let parts = tools(&reply);
    assert_eq!(
        parts[1]["input"],
        json!({ "path": "a", "old_string": "two", "new_string": "zwei é", "replace_all": false })
    );
    let why = parts[2]["output"]["text"].as_str().unwrap();
    assert!(why.starts_with("old_string is in a 2 times."), "{why}");
    let calls = upstream.calls.lock().unwrap();
    assert_eq!(calls.replies[0]["tools"].as_array().unwrap().len(), 4);
    let last = calls.replies.last().unwrap();
    assert_eq!(last["messages"][14]["content"], "Changed in 2 place(s).");
}

#[sqlx::test(migrations = false)]
async fn an_older_client_gets_no_step_that_it_does_not_know(pool: PgPool) {
    let (upstream, _home, device, files) = setup(&pool).await;
    let computer = add(&pool, Fault::None).await;
    let edit = json!(["edit_file", { "path": "a", "old_string": "old", "new_string": "new" }]);
    let (chat, run, reply, mut start) = files.run(&device, &json!([command("put a old"), edit]));
    start["computer"].as_object_mut().unwrap().remove("files");
    assert_eq!(device.put_run(run, &start).await.status, 201);
    device.ended(run).await;
    assert_eq!(outcomes(&chat.read(&device, reply).await)[1], "invalid");
    assert_eq!(computer.file("a").unwrap(), b"old");
    let calls = upstream.calls.lock().unwrap();
    assert_eq!(calls.replies[0]["tools"].as_array().unwrap().len(), 3);
}

#[sqlx::test(migrations = false)]
async fn of_search_and_computer_the_first_used_takes_the_other_away(pool: PgPool) {
    let (upstream, _home, device, files) = setup(&pool).await;
    add(&pool, Fault::None).await;
    let search = json!(["web_search", { "query": "tides" }]);
    let say = command("say hello");
    for (steps, kinds, tools, searches) in [
        (json!([say, search, say]), ["tool"; 3], 4, 0),
        (json!([search, say, search]), ["search"; 3], 1, 1),
    ] {
        let (chat, run, reply, mut start) = files.run(&device, &steps);
        start["search"] = true.into();
        assert_eq!(device.put_run(run, &start).await.status, 201);
        assert_eq!(device.ended(run).await["state"], "done");
        let reply = chat.read(&device, reply).await;
        let parts = reply["parts"].as_array().unwrap().iter();
        let parts = parts.filter(|part| part["type"] == "tool" || part["type"] == "search");
        let used: Vec<_> = parts.map(|part| part["type"].as_str().unwrap()).collect();
        assert_eq!(used, kinds);
        let mut calls = upstream.calls.lock().unwrap();
        let offered = |call: &Value| call["tools"].as_array().map_or(0, Vec::len);
        let replies = std::mem::take(&mut calls.replies);
        assert_eq!((offered(&replies[0]), offered(&replies[1])), (5, tools));
        // A query that is not the model's leaves nothing.
        let asked = std::mem::take(&mut calls.searches);
        assert!(asked.iter().all(|asked| asked["query"] == "tides"));
        assert_eq!(asked.len().min(1), searches);
    }
}

#[sqlx::test(migrations = false)]
async fn of_links_and_computer_the_first_used_takes_the_other_away(pool: PgPool) {
    let (upstream, _home, device, files) = setup(&pool).await;
    add(&pool, Fault::None).await;
    let link = "https://example.com/tides";
    let read = json!(["read_page", { "page": 1 }]);
    let say = command("say hello");
    for (steps, kinds, tools, opened) in [
        (json!([say, read, say]), &["tool"; 3][..], 4, 0),
        (json!([read, say]), &["page"; 2][..], 1, 1),
    ] {
        let (chat, run, reply, mut start) = files.run(&device, &steps);
        let earlier = json!({ "role": "user", "content": format!("See {link}") });
        start["messages"].as_array_mut().unwrap().insert(0, earlier);
        start["links"] = json!([link]);
        assert_eq!(device.put_run(run, &start).await.status, 201);
        assert_eq!(device.ended(run).await["state"], "done");
        let reply = chat.read(&device, reply).await;
        let parts = reply["parts"].as_array().unwrap().iter();
        let parts = parts.filter(|part| part["type"] == "tool" || part["type"] == "page");
        let used: Vec<_> = parts.map(|part| part["type"].as_str().unwrap()).collect();
        assert_eq!(used, kinds);
        let mut calls = upstream.calls.lock().unwrap();
        let offered = |call: &Value| call["tools"].as_array().map_or(0, Vec::len);
        let replies = std::mem::take(&mut calls.replies);
        assert_eq!((offered(&replies[0]), offered(&replies[1])), (5, tools));
        assert_eq!(std::mem::take(&mut calls.pages).len(), opened);
    }
}

#[sqlx::test(migrations = false)]
async fn a_reply_that_goes_on_has_only_what_it_used_before(pool: PgPool) {
    let (upstream, _home, device, files) = setup(&pool).await;
    add(&pool, Fault::None).await;
    let link = "https://example.com/tides";
    let search = json!(["web_search", { "query": "tides" }]);
    let read = json!(["read_page", { "page": 1 }]);
    let say = command("say hello");
    let (web, computer) = (["web_search", "read_page"], ["run_command", "edit_file"]);
    for (before, then, kinds, has, has_not) in [
        (&search, &say, ["search", "page"], web, computer),
        (&read, &say, ["search", "page"], web, computer),
        (&say, &search, ["tool", "tool"], computer, web),
    ] {
        let begin = |steps: Value| {
            let (chat, run, reply, mut start) = files.run(&device, &steps);
            let earlier = json!({ "role": "user", "content": format!("See {link}") });
            start["messages"].as_array_mut().unwrap().insert(0, earlier);
            start["links"] = json!([link]);
            start["search"] = true.into();
            (chat, run, reply, start)
        };
        let (chat, run, reply, mut start) = begin(json!([before]));
        assert_eq!(device.put_run(run, &start).await.status, 201);
        assert_eq!(device.ended(run).await["state"], "done");
        upstream.calls.lock().unwrap().replies.clear();

        // The model of this run carries out what the other message says.
        start["messages"] = begin(json!([then])).3["messages"].take();
        start["store"]["new_chat"] = Value::Null;
        start["store"]["records"] = json!([]);
        start["store"]["reply"]["append"] = true.into();
        start["store"]["reply"]["base_revision"] =
            chat.stored(&device, reply).await["revision"].take();
        let second = Uuid::now_v7();
        assert_eq!(device.put_run(second, &start).await.status, 201);
        assert_eq!(device.ended(second).await["state"], "done");

        let reply = chat.read(&device, reply).await;
        let parts = reply["parts"].as_array().unwrap().iter();
        let used: Vec<_> = parts.filter_map(|part| part["type"].as_str()).collect();
        let used: Vec<_> = used
            .into_iter()
            .filter(|kind| ["search", "page", "tool"].contains(kind))
            .collect();
        assert!(used.len() > 1, "{used:?}");
        assert!(used.iter().all(|kind| kinds.contains(kind)), "{used:?}");
        let calls = upstream.calls.lock().unwrap();
        for call in &calls.replies {
            let offered = call["tools"].to_string();
            assert!(
                has_not.iter().all(|name| !offered.contains(name)),
                "{offered}"
            );
        }
        let offered = calls.replies[0]["tools"].to_string();
        assert!(has.iter().all(|name| offered.contains(name)), "{offered}");
    }
}

#[sqlx::test(migrations = false)]
async fn a_research_never_has_the_computer(pool: PgPool) {
    let (_upstream, _home, device, files) = setup(&pool).await;
    let (_, run, _, mut start) = files.run(&device, &json!([]));
    start["research"] = json!({ "steps": ["a"] });
    assert_eq!(device.put_run(run, &start).await.status, 400);
    start.as_object_mut().unwrap().remove("computer");
    assert_eq!(device.put_run(run, &start).await.status, 201);
}

#[sqlx::test(migrations = false)]
async fn output_never_shows_beside_silence(pool: PgPool) {
    let (_upstream, _home, device, files) = setup(&pool).await;
    add(&pool, Fault::None).await;
    let (_, run, _) = files
        .start(&device, &json!([command("flood"), command("hang")]))
        .await;
    let mut events = device.follow(run, 0).await;
    let mut shown = 0;
    loop {
        let event = events.event().await.unwrap();
        if event["event"]["type"] == "tool_output" {
            let text = format!("id: {}\ndata: {event}\n\n", event["cursor"]);
            assert!(text.len() < 1021, "{}", text.len());
            shown += 1;
        }
        if event["event"]["type"] == "tool_result" {
            break;
        }
    }
    assert_eq!(shown, 6);
    device.cancel(run).await;
}

#[sqlx::test(migrations = false)]
async fn a_save_that_breaks_off_changes_nothing(pool: PgPool) {
    let (upstream, home, device, files) = setup(&pool).await;
    let first = add(&pool, Fault::None).await;
    let steps = json!([command("put a old"), command("fill b 9000000")]);
    files.work(&device, &steps).await;
    let saved = files.head(&device).await["files"].clone();
    assert_eq!(saved["pieces"].as_array().unwrap().len(), 2);

    // The instance is gone before the first piece, and after it.
    let (mut home, mut device, mut computer) = (home, device, first);
    for hangs_after in [0, 8_500_000] {
        computer.inside.lock().unwrap().save_hangs_after = Some(hangs_after);
        let (_, run, _) = files.start(&device, &json!([command("put a new")])).await;
        let stored = 2 + hangs_after / 8_000_000;
        let waits = async {
            while files.head(&device).await.get("pending").is_none()
                || blobs(&pool, &files.0).await.len() != stored
            {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        };
        tokio::time::timeout(PATIENCE, waits).await.unwrap();
        drop(home);
        computer.destroy();
        assert_eq!(computer.file("a"), None);

        home = Instance::start_with(&upstream, &pool, with_computers).await;
        device = device.at(home.address).await;
        assert_eq!(files.head(&device).await["files"], saved);
        // Once the lease of the lost run has ended.
        assert_eq!(device.ended(run).await["state"], "interrupted");
        computer = add(&pool, Fault::None).await;
        let reply = files
            .work(&device, &json!([["give_file", { "path": "a" }]]))
            .await;
        assert_eq!(tools(&reply)[0]["output"]["file"]["size"], 3);
        assert_eq!(computer.file("b").unwrap().len(), 9_000_000);
        // That one changed nothing, so it saved nothing.
        assert_eq!(files.head(&device).await["files"], saved);
    }

    // The next save leaves nothing of the broken ones.
    files.work(&device, &json!([command("put a newer")])).await;
    let head = files.head(&device).await;
    assert!(head.get("pending").is_none());
    assert_eq!(blobs(&pool, &files.0).await, ids(&head["files"]["pieces"]));

    // More than may be saved: the last save stays, and the reply says so.
    let too_much = json!([command("fill c 67200000")]);
    let reply = files.work(&device, &too_much).await;
    assert_eq!(reply["unsavedFiles"], "tooLarge");
    assert_eq!(files.head(&device).await, head);
    assert_eq!(blobs(&pool, &files.0).await, ids(&head["files"]["pieces"]));
}

#[sqlx::test(migrations = false)]
async fn one_run_has_the_computer_and_the_next_finds_it(pool: PgPool) {
    let (upstream, home, device, files) = setup(&pool).await;
    let computer = add(&pool, Fault::None).await;
    let (_, run, _) = files
        .start(&device, &json!([command("put a unsaved"), command("hang")]))
        .await;
    until("the command runs", || computer.heard("hang") == 1).await;
    let reply = files.work(&device, &json!([command("cat a")])).await;
    assert_eq!(outcomes(&reply), ["busy"]);
    // Somebody else has no part in it.
    let bob = Device::new(home.address, "redpill", "sk-bob").await;
    bob.make_vault().await;
    let of_bob = Files::new(&bob).await;
    let reply = of_bob.work(&bob, &json!([command("cat a")])).await;
    assert_eq!(outcomes(&reply), ["noneFree"]);

    // The instance is lost. Another finds the machine as it was left.
    let other = Instance::start_with(&upstream, &pool, with_computers).await;
    let device = device.at(other.address).await;
    drop(home);
    device.ended(run).await;
    let reply = files.work(&device, &json!([command("cat a")])).await;
    assert_eq!(outcomes(&reply), ["unsaved"]);
    assert_eq!(computer.heard("PUT /v1/workspace"), 0);
    // Nor are the files lost that the first left there, though this one changed none.
    computer.destroy();
    add(&pool, Fault::None).await;
    let reply = files.work(&device, &json!([command("cat a")])).await;
    assert_eq!(outcomes(&reply), ["unsaved"]);
}

/// How many files wait for a run.
async fn run_files(pool: &PgPool) -> i64 {
    let count = sqlx::query_scalar("select count(*) from run_files");
    count.fetch_one(pool).await.unwrap()
}

#[sqlx::test(migrations = false)]
async fn without_a_computer_a_run_takes_no_files(pool: PgPool) {
    let (_upstream, _home, device) = crate::setup(&pool).await;
    let path = format!("/v1/runs/{}/files/{}", Uuid::now_v7(), Uuid::new_v4());
    assert_eq!(device.send("PUT", &path, &[1; 64]).await.status, 400);
    assert_eq!(run_files(&pool).await, 0);
}

#[sqlx::test(migrations = false)]
async fn what_a_message_brings_is_for_its_own_run_alone(pool: PgPool) {
    let (upstream, _home, device, files) = setup(&pool).await;
    let computer = add(&pool, Fault::None).await;
    // One run uses no computer. Nothing of it is there for the next, in another chat.
    for (steps, name) in [(json!([]), "other"), (json!([command("say on")]), "an")] {
        let (_, run, _, mut start) = files.run(&device, &steps);
        files
            .attach(&device, run, &mut start, name, name.as_bytes())
            .await;
        assert_eq!(run_files(&pool).await, 1);
        assert_eq!(device.put_run(run, &start).await.status, 201);
        assert_eq!(device.ended(run).await["state"], "done");
        assert_eq!(run_files(&pool).await, 0);
    }
    let names = || Vec::from_iter(computer.inside.lock().unwrap().files.keys().cloned());
    assert_eq!(names(), ["uploads/an"]);

    // What another file of this name was made into stays, and the model is told. So it
    // is of one that never came, and of one of another run.
    let (_, other, _, mut theirs) = files.run(&device, &json!([]));
    files
        .attach(&device, other, &mut theirs, "theirs", b"no")
        .await;
    let (_, run, _, mut start) = files.run(&device, &json!([command("say on")]));
    files
        .attach(&device, run, &mut start, "an", b"second")
        .await;
    let list = start["computer"]["files"].as_array_mut().unwrap();
    list.push(theirs["computer"]["files"][0].clone());
    assert_eq!(device.put_run(run, &start).await.status, 201);
    device.ended(run).await;
    assert_eq!(names(), ["uploads/an", "uploads/an (2)"]);
    let calls = upstream.calls.lock().unwrap().replies.clone();
    let told = calls.last().unwrap()["messages"][2]["content"]
        .as_str()
        .unwrap();
    assert!(
        told.contains("an is in /workspace/uploads/an (2)"),
        "{told}"
    );
    assert!(
        told.ends_with("theirs could not be put on the computer."),
        "{told}"
    );
}

#[sqlx::test(migrations = false)]
async fn files_of_a_run_that_never_starts_go(pool: PgPool) {
    let (_upstream, home, device, files) = setup(&pool).await;
    let put = async |run: Uuid, id: Uuid, size: usize| {
        let path = format!("/v1/runs/{run}/files/{id}");
        device.send("PUT", &path, &vec![1; size]).await.status
    };
    // Stopped while they are on their way: also what comes later is refused.
    let run = Uuid::now_v7();
    assert_eq!(put(run, Uuid::new_v4(), 10).await, 204);
    assert_eq!(device.cancel(run).await.json().await["state"], "stopped");
    assert_eq!(run_files(&pool).await, 0);
    assert_eq!(put(run, Uuid::new_v4(), 10).await, 409);

    // So many for a run, so much for a vault. Sent again, one takes its own place.
    let run = Uuid::now_v7();
    let ids: Vec<_> = (0..10).map(|_| Uuid::new_v4()).collect();
    for id in &ids {
        assert_eq!(put(run, *id, 10).await, 204);
    }
    assert_eq!(put(run, ids[0], 20).await, 204);
    assert_eq!(put(run, Uuid::new_v4(), 10).await, 413);
    for (at, status) in [204, 204, 204, 204, 204, 204, 413].into_iter().enumerate() {
        assert_eq!(put(Uuid::now_v7(), ids[0], 10 << 20).await, status, "{at}");
    }

    // After an hour a run does not get them, and the next look removes them.
    let (chat, run, reply, mut start) = files.run(&device, &json!([command("cat uploads/an")]));
    sqlx::query("truncate run_files")
        .execute(&pool)
        .await
        .unwrap();
    files.attach(&device, run, &mut start, "an", b"old").await;
    sqlx::query("update run_files set created_at = now() - interval '61 minutes'")
        .execute(&pool)
        .await
        .unwrap();
    add(&pool, Fault::None).await;
    let (_, running, _) = files.start(&device, &json!([command("hang")])).await;
    assert_eq!(device.put_run(run, &start).await.status, 201);
    device.cancel(running).await;
    device.ended(run).await;
    assert_ne!(outcomes(&chat.read(&device, reply).await), ["old"]);
    files
        .attach(&device, Uuid::now_v7(), &mut start, "an", b"old")
        .await;
    sqlx::query("update run_files set created_at = now() - interval '61 minutes'")
        .execute(&pool)
        .await
        .unwrap();
    drop(home);
    // An instance looks as it starts, and then each minute.
    let upstream = common::upstream().await;
    let _home = Instance::start_with(&upstream, &pool, with_computers).await;
    let gone = async {
        while run_files(&pool).await > 0 {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    };
    tokio::time::timeout(PATIENCE, gone).await.unwrap();
}

#[sqlx::test(migrations = false)]
async fn what_a_message_brought_goes_with_a_deleted_chat_and_does_not_come_back(pool: PgPool) {
    let (_upstream, home, device, files) = setup(&pool).await;
    add(&pool, Fault::None).await;
    let (chat, run, _, mut start) = files.run(&device, &json!([command("hang")]));
    files.attach(&device, run, &mut start, "an", b"mine").await;
    assert_eq!(device.put_run(run, &start).await.status, 201);
    while device.delete_chat(chat.id).await.status != 204 {}
    assert_eq!(device.ended(run).await["state"], "stopped");
    // An instance looks as it starts, and then each minute.
    drop(home);
    let upstream = common::upstream().await;
    let home = Instance::start_with(&upstream, &pool, with_computers).await;
    let gone = async {
        while run_files(&pool).await > 0 {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    };
    tokio::time::timeout(PATIENCE, gone).await.unwrap();
    let device = device.at(home.address).await;
    let back = json!({ "chat": chat.id });
    assert_eq!(device.post_json("/v1/removed", &back).await.status, 204);
    let question = start["store"]["records"][0]["id"].as_str().unwrap();
    chat.read(&device, question.parse().unwrap()).await;
    assert_eq!(run_files(&pool).await, 0);
}

#[sqlx::test(migrations = false)]
async fn a_fault_of_ours_wastes_no_computers(pool: PgPool) {
    let (upstream, home, device, files) = setup(&pool).await;
    let own = add(&pool, Fault::None).await;
    files.work(&device, &json!([command("put a kept")])).await;
    for _ in 0..4 {
        add(&pool, Fault::None).await;
    }
    drop(home);
    // Nobody can be asked for Intel's certificates.
    let offline = Instance::start_with(&upstream, &pool, |config| {
        with_computers(config);
        config.computer.as_mut().unwrap().quotes = QuoteCheck::Offline;
    })
    .await;
    let there = device.at(offline.address).await;
    for _ in 0..2 {
        let reply = files.work(&there, &json!([command("cat a")])).await;
        assert_eq!(outcomes(&reply), ["unavailable"]);
    }
    assert_eq!(known(&pool).await, (5, 1));
    assert!(!own.is_destroyed());

    // However many are bad, a step tries only some.
    sqlx::query("delete from computers")
        .execute(&pool)
        .await
        .unwrap();
    for _ in 0..5 {
        add(&pool, Fault::OtherRelease).await;
    }
    drop(offline);
    let home = Instance::start_with(&upstream, &pool, with_computers).await;
    let there = device.at(home.address).await;
    let reply = files.work(&there, &json!([command("cat a")])).await;
    assert_eq!(outcomes(&reply), ["noneFree"]);
    assert_eq!(known(&pool).await, (2, 0));
}

#[sqlx::test(migrations = false)]
async fn nothing_of_a_deleted_computer_comes_back(pool: PgPool) {
    let (_upstream, _home, device, files) = setup(&pool).await;
    let delete = async |files: &Files| {
        assert_eq!(device.delete_chat(files.0.id).await.status, 204);
    };
    // While a command runs, and while the files are being saved.
    for in_save in [false, true] {
        let files = if in_save {
            Files::new(&device).await
        } else {
            Files(files.0.clone())
        };
        let computer = add(&pool, Fault::None).await;
        let steps = match in_save {
            true => json!([command("fill a 9000000")]),
            false => json!([command("put a planted"), command("say 1"), command("hang")]),
        };
        if in_save {
            computer.inside.lock().unwrap().save_hangs_after = Some(8_500_000);
        }
        let (chat, run, reply) = files.start(&device, &steps).await;
        until("it has begun", || match in_save {
            true => computer.heard("GET /v1/workspace") == 1,
            false => computer.heard("hang") == 1,
        })
        .await;
        delete(&files).await;
        if in_save {
            computer.destroy();
        } else {
            device.cancel(run).await;
        }
        device.ended(run).await;
        until("the machine ends", || computer.is_destroyed()).await;
        assert_eq!(chat.read(&device, reply).await["unsavedFiles"], "notFound");
        assert!(blobs(&pool, &files.0).await.is_empty());
        let (_, _, _, start) = files.run(&device, &json!([]));
        assert_eq!(device.put_run(Uuid::now_v7(), &start).await.status, 404);
    }
    // Between two steps: the next is not carried out.
    let files = Files::new(&device).await;
    let computer = add(&pool, Fault::None).await;
    let steps: Vec<_> = (0..25).map(|at| command(&format!("say {at}"))).collect();
    let (chat, run, reply) = files.start(&device, &json!(steps)).await;
    until("it works", || computer.heard("say 1") == 1).await;
    delete(&files).await;
    device.ended(run).await;
    let reply = chat.read(&device, reply).await;
    assert_eq!(outcomes(&reply).last().unwrap(), "deleted");
    assert!(tools(&reply).len() < 25);
}

#[sqlx::test(migrations = false)]
async fn a_run_with_a_computer_has_its_conditions(pool: PgPool) {
    let (upstream, _home, device, files) = setup(&pool).await;
    add(&pool, Fault::None).await;
    let refused = async |device: &Device, change: &dyn Fn(&mut Value)| {
        let (_, run, _, mut start) = files.run(device, &json!([command("say no")]));
        change(&mut start);
        device.put_run(run, &start).await.kind().await
    };
    for change in [
        &|start: &mut Value| start["kind"] = "compaction".into(),
        &|start: &mut Value| {
            start.as_object_mut().unwrap().remove("store");
        },
        &|start: &mut Value| start["computer"]["chat_id"] = start["store"]["chat_id"].clone(),
        &|start: &mut Value| start["computer"]["key"] = "AAAA".into(),
        &|start: &mut Value| {
            start["computer"]["files"] = json!([{ "id": Uuid::nil(), "name": "../x" }]);
        },
        // Pages of strangers never stand beside its files.
        &|start: &mut Value| start["research"] = json!({ "steps": ["One"] }),
    ] as [&dyn Fn(&mut Value); 6]
    {
        assert_eq!(refused(&device, change).await, "invalidRequest");
    }

    // Without the setting there is nothing of it.
    let without = Instance::start(&upstream, &pool).await;
    let elsewhere = device.at(without.address).await;
    let features = elsewhere.get("/v1/features").await.json().await;
    assert!(features.get("workspace").is_none());
    assert_eq!(refused(&elsewhere, &|_| {}).await, "invalidRequest");

    // So many steps, and then the model has to answer.
    let steps: Vec<_> = (0..40).map(|_| command("say on")).collect();
    let reply = files.work(&device, &json!(steps)).await;
    assert_eq!(tools(&reply).len(), 30);
    assert!(text_of(&reply).ends_with(&words(5)));

    // With another key its files cannot be read, and are not written over.
    let head = files.head(&device).await;
    let mut other = files.0.clone();
    other.key = [9; 32];
    let reply = Files(other)
        .work(&device, &json!([command("put a b")]))
        .await;
    assert_eq!(outcomes(&reply), ["files"]);
    assert_eq!(files.head(&device).await, head);
}

/// `tests/real-computers.sh` starts this and two computers of `services/computer`,
/// whose boxes are real. Their guest agents are here, in the folder that they share.
#[sqlx::test(migrations = false)]
#[ignore = "started by tests/real-computers.sh"]
async fn real_computers_do_what_the_stand_ins_do(pool: PgPool) {
    let (_upstream, _home, device, files) = setup(&pool).await;
    let shared = std::env::var("COMPUTERS").expect("the shared folder");
    let start = async |name: &str| {
        let socket = std::path::Path::new(&shared).join(name).join("dstack.sock");
        let socket = tokio::net::UnixListener::bind(socket).unwrap();
        common::guest::serve(machine("computer"), socket);
        let listens = async {
            while tokio::net::TcpStream::connect((name, 8443)).await.is_err() {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        };
        tokio::time::timeout(PATIENCE, listens).await.unwrap();
        sqlx::query("insert into computers (address) values ($1)")
            .bind(format!("{name}:8443"))
            .execute(&pool)
            .await
            .unwrap();
    };
    start("computer-1").await;
    let script = "print('sum', 1 + 1)\n";
    let steps = json!([
        ["write_file", { "path": "a/sum.py", "content": script }],
        command("python3 a/sum.py > result.txt; cat result.txt; ln -s result.txt link"),
        ["give_file", { "path": "result.txt" }],
        ["give_file", { "path": "../etc/shadow" }],
        command("seq 1 100000"),
        ["run_command", { "command": "echo before; sleep 60", "timeout_seconds": 1 }],
        command("python3 -c 'a = bytearray(4 << 30)'"),
        command("head -c 9000000 /dev/urandom > large; sha256sum large"),
        command("exit 3"),
        ["edit_file", { "path": "link", "old_string": "sum 2", "new_string": "sum ü" }],
        command("cat result.txt uploads/an; readlink link"),
    ]);
    let (chat, run, reply, mut start_of) = files.run(&device, &steps);
    files
        .attach(&device, run, &mut start_of, "an", b"attached\n")
        .await;
    assert_eq!(device.put_run(run, &start_of).await.status, 201);
    assert_eq!(device.ended(run).await["state"], "done");
    let reply = chat.read(&device, reply).await;
    let parts = tools(&reply);
    assert_eq!(parts.len(), 11, "{parts:?}");
    assert_eq!(parts[9]["output"]["places"], 1);
    assert_eq!(parts[10]["output"]["text"], "sum ü\nattached\nresult.txt\n");
    assert_eq!(parts[1]["output"]["text"], "sum 2\n");
    assert_eq!(parts[2]["output"]["file"]["size"], 6);
    assert_eq!(parts[3]["state"], "output-error");
    assert_eq!(parts[4]["output"]["length"], 588_895);
    assert_eq!(
        parts[5]["output"],
        json!({ "text": "before\n", "killed": "time" })
    );
    assert_eq!(parts[6]["output"]["killed"], "memory");
    assert_eq!(parts[8]["output"]["exit"], 3);
    assert!(reply.get("unsavedFiles").is_none());

    // Stopped, it is ours again at once, and still has its files.
    let steps = json!([command("touch late; echo up; sleep 60")]);
    let (_, run, _) = files.start(&device, &steps).await;
    let mut events = device.follow(run, 0).await;
    while events.event().await.unwrap()["event"]["type"] != "tool_output" {}
    assert_eq!(device.cancel(run).await.json().await["state"], "stopped");
    device.ended(run).await;
    let look = json!([command("sha256sum large; readlink link; ls late")]);
    let known = outcomes(&files.work(&device, &look).await);

    // The other one gets the saved files.
    sqlx::query("delete from computers")
        .execute(&pool)
        .await
        .unwrap();
    start("computer-2").await;
    let loaded = outcomes(&files.work(&device, &look).await);
    assert_eq!(known, loaded);
    let sum = parts[7]["output"]["text"].as_str().unwrap();
    assert_eq!(loaded, [format!("{sum}result.txt\nlate\n")]);
}

#[sqlx::test(migrations = false)]
async fn a_document_and_the_computer_work_in_one_reply_without_reopening_the_web(pool: PgPool) {
    let (upstream, _home, device, files) = setup(&pool).await;
    let server = Instance::start_with(&upstream, &pool, |config| {
        with_computers(config);
        config.documents = true;
        config.document_writes = true;
    })
    .await;
    let there = device.at(server.address).await;
    add(&pool, Fault::None).await;
    let steps = json!([
        command("say hello"),
        ["document_edit", {"old":"long","text":"short"}],
        command("say done"),
        ["say", "Updated."]
    ]);
    let (chat, run, reply, mut start) = files.run(&there, &steps);
    start["document"] = json!({"open":true,"token":"a".repeat(64)});
    start["search"] = true.into();
    assert_eq!(there.put_run(run, &start).await.status, 201);
    let mut stream = there.follow(run, 0).await;
    let path = format!("/v1/runs/{run}/folder");
    let mut request = json!({"token":"a".repeat(64)});
    loop {
        let event = stream.event().await.unwrap();
        let hint = &event["event"];
        assert_ne!(hint["type"], "end");
        if hint["name"] == "document_edit" || hint["type"] == "snapshot" {
            let step = there.post_json(&path, &request).await.json().await;
            if step["pending"]["name"] == "document_edit" {
                request["result"] = json!({"step":step["pending"]["step"], "text":"letter"});
                break;
            }
        }
    }
    assert_eq!(there.post_json(&path, &request).await.status, 200);
    assert_eq!(there.ended(run).await["state"], "done");
    assert_eq!(
        outcomes(&chat.read(&there, reply).await),
        ["hello", "letter", "done"]
    );
    let calls = upstream.calls.lock().unwrap();
    for call in &calls.replies[1..] {
        assert!(!call["tools"].to_string().contains("web_search"));
    }
}
