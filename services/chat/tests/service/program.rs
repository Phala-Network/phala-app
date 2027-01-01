//! The program: its settings, and how it ends without breaking off a reply.

use chat_service::{PushConfig, PushServices, Timing};

use crate::*;

/// Not a test: the process that the tests below ask to end.
#[tokio::test]
#[ignore = "started by other tests"]
async fn an_instance_of_its_own() {
    let var = |name| std::env::var(name).unwrap();
    let upstream = upstream().await;
    let listener = TcpListener::bind(var("LISTEN")).await.unwrap();
    let timing = Timing {
        stop_within: Duration::from_secs(var("STOP_WITHIN").parse().unwrap()),
        ..quick_timing()
    };
    let mut config = config(listener.local_addr().unwrap(), &upstream, timing);
    config.push = std::env::var("PUSH_SERVICE").ok().map(|origin| PushConfig {
        key: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc"
            .to_owned()
            .into(),
        contact: "mailto:push@example.com".into(),
        services: PushServices::StandIn(origin),
    });
    let database = var("DATABASE_URL").parse().unwrap();
    let instance = chat_service::start(config, database).await.unwrap();
    chat_service::serve(listener, instance).await.unwrap();
}

async fn free_address() -> SocketAddr {
    let port = TcpListener::bind("127.0.0.1:0").await.unwrap();
    port.local_addr().unwrap()
}

/// Runs an instance in a process of its own, which lets its runs go on for so many
/// seconds when it is asked to end.
async fn process(pool: &PgPool, address: SocketAddr, stop_within: u64) -> tokio::process::Child {
    process_with(pool, address, stop_within, &[]).await
}

async fn process_with(
    pool: &PgPool,
    address: SocketAddr,
    stop_within: u64,
    variables: &[(&str, &str)],
) -> tokio::process::Child {
    let child = tokio::process::Command::new(std::env::current_exe().unwrap())
        .args(["--ignored", "--exact", "program::an_instance_of_its_own"])
        .env("LISTEN", address.to_string())
        .env("STOP_WITHIN", stop_within.to_string())
        .env("DATABASE_URL", database_url(pool).await)
        .envs(variables.iter().copied())
        .stdout(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    while tokio::net::TcpStream::connect(address).await.is_err() {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    child
}

/// The same with a device that made a vault there.
async fn process_with_vault(pool: &PgPool, stop_within: u64) -> (tokio::process::Child, Device) {
    let address = free_address().await;
    let child = process(pool, address, stop_within).await;
    let device = Device::new(address, "redpill", "sk-alice").await;
    device.make_vault().await;
    (child, device)
}

#[sqlx::test(migrations = false)]
async fn an_instance_that_is_asked_to_end_still_tells_of_its_last_reply(pool: PgPool) {
    // What the push service gets here, the process knows by its environment.
    let push = upstream().await;
    let origin = format!("http://{}", push.address);
    let address = free_address().await;
    let mut child = process_with(&pool, address, 20, &[("PUSH_SERVICE", &origin)]).await;
    let device = Device::new(address, "redpill", "sk-alice").await;
    device.make_vault().await;
    let body = json!({ "web": { "address": format!("{origin}/push/phone") } });
    let path = format!("/v1/push/{}", Uuid::now_v7());
    assert_eq!(device.put(&path, &body).await.status, 204);
    let (run, _, start) = ChatOnDevice::new(&device).first_run("quick", "Hello");
    assert_eq!(device.put_run(run, &start).await.status, 201);
    device.ended(run).await;
    ask_to_end(&child).await;
    let ended = tokio::time::timeout(PATIENCE, child.wait()).await;
    assert!(ended.expect("it ends").unwrap().success());
    assert_eq!(push.calls.lock().unwrap().pushes.len(), 1);
}

async fn ask_to_end(child: &tokio::process::Child) {
    let kill = format!("kill -TERM {}", child.id().unwrap());
    let mut sh = tokio::process::Command::new("sh");
    let asked = sh.args(["-c", &kill]).status();
    assert!(asked.await.unwrap().success());
}

async fn accepts(device: &Device) -> bool {
    let list = reqwest::get(format!("{}/v1/instances", device.instance));
    let list: Value = list.await.unwrap().json().await.unwrap();
    list["instances"][0]["accepting"] == true
}

#[sqlx::test(migrations = false)]
async fn an_instance_that_is_asked_to_end_finishes_its_replies(pool: PgPool) {
    let (mut child, device) = process_with_vault(&pool, 60).await;
    // One that says nothing keeps nobody waiting.
    let address = device.instance.trim_start_matches("http://");
    let _silent = tokio::net::TcpStream::connect(address).await.unwrap();
    let chat = ChatOnDevice::new(&device);
    let (run, reply, start) = chat.first_run("slow", "Hello");
    let path = format!("/v1/runs/{run}");
    assert_eq!(device.put(&path, &start).await.status, 201);
    let mut events = device.follow(run, 0).await;
    events.event().await.unwrap();
    assert!(accepts(&device).await);
    ask_to_end(&child).await;
    while accepts(&device).await {}
    // Nothing new starts here. What is known can still be asked for.
    assert_eq!(self::start(&device, "quick").await.1, 503);
    assert_eq!(device.put(&path, &start).await.status, 200);
    let late = device.follow(run, 0).await;
    ask_to_end(&child).await;
    let events = events.events().await;
    assert_eq!(events.last().unwrap()["event"]["state"], "done");
    assert_eq!(late.events().await.last(), events.last());
    let ended = tokio::time::timeout(PATIENCE, child.wait());
    assert!(ended.await.expect("it ends").unwrap().success());

    let next = Instance::start(&upstream().await, &pool).await;
    let device = device.at(next.address).await;
    assert_eq!(text_of(&chat.read(&device, reply).await), words(100));
}

#[sqlx::test(migrations = false)]
async fn a_reply_that_takes_too_long_is_interrupted_at_once(pool: PgPool) {
    let (mut child, device) = process_with_vault(&pool, 1).await;
    let chat = ChatOnDevice::new(&device);
    let (run, reply, start) = chat.first_run("endless", "Hello");
    let started = device.put_run(run, &start).await;
    assert_eq!(started.status, 201);
    until_saved(&device, &chat, reply, "word5").await;
    ask_to_end(&child).await;
    assert!(child.wait().await.unwrap().success());
    let state: String = sqlx::query_scalar("select state::text from runs")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(state, "interrupted");
    let next = Instance::start(&upstream().await, &pool).await;
    let device = device.at(next.address).await;
    assert!(text_of(&chat.read(&device, reply).await).starts_with(&words(5)));
}

#[sqlx::test(migrations = false)]
async fn a_planned_update_interrupts_no_reply_however_long(pool: PgPool) {
    // The reply takes 5 s, and the process would give it 1 s.
    let (mut child, device) = process_with_vault(&pool, 1).await;
    let chat = ChatOnDevice::new(&device);
    let (run, reply, start) = chat.first_run("slow", "Hello");
    let path = format!("/v1/runs/{run}");
    assert_eq!(device.put(&path, &start).await.status, 201);
    let mark = async |statement: &'static str| {
        let marked = sqlx::query(statement).bind(&device.instance);
        assert_eq!(marked.execute(&pool).await.unwrap().rows_affected(), 1);
    };
    mark("insert into draining (instance) values ($1)").await;
    while accepts(&device).await {}
    assert_eq!(self::start(&device, "quick").await.1, 503);
    let unfinished = async || -> Option<i32> {
        let left = sqlx::query_scalar("select unfinished from draining");
        left.fetch_one(&pool).await.unwrap()
    };
    let mut told = Vec::new();
    while told.last() != Some(&0) {
        told.extend(unfinished().await);
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(told[0], 1);
    ask_to_end(&child).await;
    assert!(child.wait().await.unwrap().success());

    // The updated one stays apart until the operator has looked at it.
    let address = device.instance.trim_start_matches("http://");
    let _updated = process(&pool, address.parse().unwrap(), 1).await;
    let device = device.at(&device.instance).await;
    assert_eq!(text_of(&chat.read(&device, reply).await), words(100));
    while accepts(&device).await {}
    mark("delete from draining where instance = $1").await;
    while !accepts(&device).await {}
    assert_eq!(self::start(&device, "quick").await.1, 201);
}

async fn database_url(pool: &PgPool) -> String {
    let database: String = sqlx::query_scalar("select current_database()")
        .fetch_one(pool)
        .await
        .unwrap();
    let mut url: reqwest::Url = std::env::var("DATABASE_URL").unwrap().parse().unwrap();
    url.set_path(&database);
    url.into()
}

#[sqlx::test(migrations = false)]
async fn the_program_runs_from_its_settings(pool: PgPool) {
    let address = free_address().await;
    let settings = |guest: &str| {
        json!({
            "listen": address,
            "instance": format!("http://{address}"),
            "instances": [format!("http://{address}")],
            "guest": guest,
            "source": { "repo_url": "https://example.com/chat", "repo_commit": "00" },
            "gateway": "https://127.0.0.1:1/v1",
            "origins": ["https://chat.example.com"],
            "gateway_releases": { "named": [serde_json::from_slice::<Value>(&measurements(0)).unwrap()] },
            "test_machine": true,
        })
    };
    let url = database_url(&pool).await;
    let file = std::env::temp_dir().join(format!("{}.json", Uuid::new_v4()));
    let start_with = |open_files: &str, settings: Value| {
        std::fs::write(&file, settings.to_string()).unwrap();
        tokio::process::Command::new("sh")
            .args(["-c", "ulimit -n $0 && exec \"$@\"", open_files])
            .arg(env!("CARGO_BIN_EXE_phala-chat-service"))
            .arg(&file)
            .env_clear()
            .env("DATABASE_URL", &url)
            .env("DATABASE_PASSWORD", "test")
            .envs(
                settings
                    .get("database")
                    .map(|_| ("PGHOSTADDR", "192.0.2.1")),
            )
            .env("PUSH_KEY", "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc")
            .stderr(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .unwrap()
    };
    let start = |settings| start_with("8192", settings);
    let ended = start_with("8191", settings("/nowhere.sock"));
    let said = ended.wait_with_output().await.unwrap().stderr;
    let said = String::from_utf8(said).unwrap();
    assert!(said.contains("raise nofile"), "{said}");
    let mut unknown = settings("/nowhere.sock");
    unknown["unknown"] = true.into();
    let mut nobody = settings(&guest_agent());
    nobody["push"] = json!({ "contact": "nobody" });
    for wrong in [settings("/nowhere.sock"), unknown, nobody] {
        let ended = start(wrong).wait_with_output().await.unwrap();
        assert_eq!(ended.status.code(), Some(1));
        assert!(!ended.stderr.is_empty());
    }
    // In production only the settings say where the database is. Not the address that a test
    // machine uses, and nothing that the library would take from a variable.
    let mut real = settings(&guest_agent());
    real["test_machine"] = false.into();
    real["gateway_releases"] =
        json!({ "list": { "url": "https://127.0.0.1:1", "root": {}, "state": "/nowhere" } });
    let mut named = real.clone();
    named["database"] =
        json!({ "address": "localhost:1", "authority": "", "system": "1", "timeline": 1 });
    for (settings, why) in [
        (real, "the settings name no database"),
        (named, "PGHOSTADDR is set"),
    ] {
        let ended = tokio::time::timeout(PATIENCE, start(settings).wait_with_output());
        let ended = ended.await.expect("it stops").unwrap();
        assert_eq!(ended.status.code(), Some(1));
        let said = String::from_utf8(ended.stderr).unwrap();
        assert!(said.contains(why), "{said}");
    }
    let mut whole = settings(&guest_agent());
    whole["push"] = json!({ "contact": "mailto:push@example.com" });
    let _running = start(whole);
    let report = format!(
        "http://{address}/v1/aci/attestation?nonce={}",
        "ab".repeat(32)
    );
    let answers = async {
        loop {
            if let Ok(answer) = reqwest::get(&report).await {
                return answer.status();
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    };
    let status = tokio::time::timeout(PATIENCE, answers).await;
    assert_eq!(status.expect("it answers"), reqwest::StatusCode::OK);
    std::fs::remove_file(&file).unwrap();
}
