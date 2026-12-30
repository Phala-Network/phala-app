//! The service from the outside: every request is sealed, the database is real,
//! and the gateway and the issuers are stand-ins.

mod common;
#[path = "service/compaction.rs"]
mod compaction;
#[path = "service/deletion.rs"]
mod deletion;
#[path = "service/search.rs"]
mod search;
#[path = "../../../apps/desktop/aci-client/tests/list_host/mod.rs"]
#[rustfmt::skip]
#[allow(dead_code, reason = "aci-client's own tests need the rest")]
mod list_host;

use std::io::Write;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use aci_client::aci::types::AttestationReport;
use aci_client::aci::verifier::{
    AppraisalInputs, ChannelEvidence, CheckId, CustodyEvidence, QuoteSource, appraise_report,
};
use aci_ohttp::OHTTP_GATEWAY_PATH;
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use chat_service::{Config, GatewayRelease, QuoteCheck, ReleaseSource, StartError, Timing};
use common::{machine::Machine, *};
use list_host::{Edition, Host};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, postgres::PgListener};
use tokio::net::TcpListener;
use uuid::Uuid;

/// One instance and a signed-in device with a key.
async fn setup(pool: &PgPool) -> (Upstream, Instance, Device) {
    let upstream = upstream().await;
    let home = Instance::start(&upstream, pool).await;
    let device = Device::new(home.address, "redpill", "sk-alice").await;
    device.make_vault().await;
    (upstream, home, device)
}

fn replies(upstream: &Upstream) -> usize {
    upstream.calls.lock().unwrap().replies.len()
}

async fn until(what: &str, mut happened: impl FnMut() -> bool) {
    for _ in 0..200 {
        if happened() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("this did not happen: {what}");
}

#[sqlx::test(migrations = false)]
async fn the_client_leaves_and_the_reply_is_there_on_return(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let (run, reply, start) = chat.first_run("slow", "Hello");
    {
        let laptop = device.clone();
        assert_eq!(
            laptop.put(&format!("/v1/runs/{run}"), &start).await.status,
            201
        );
        let mut events = laptop.follow(run, 0).await;
        events.event().await.unwrap();
        // The page is closed here, in the middle of the reply.
    }
    let phone = device.at(&device.instance).await;
    let active = phone.get("/v1/runs").await.json().await;
    assert_eq!(active["runs"][0]["id"], run.to_string());

    assert_eq!(phone.ended(run).await["state"], "done");
    let stored = chat.read(&phone, reply).await;
    assert_eq!(text_of(&stored), words(100));
    assert_eq!(stored["status"], "done");
    assert_eq!(stored["title"], "A planted title");
    assert_eq!(stored["run"]["state"], "over");
    assert_eq!(
        stored["responses"][0]["usage"],
        json!({ "inputTokens": 9, "outputTokens": 7 })
    );
    assert!(stored["responses"][0]["receipt"]["receipt_id"].is_string());
    assert_eq!(replies(&upstream), 1);
    assert_eq!(upstream.calls.lock().unwrap().abandoned, 0);
}

#[sqlx::test(migrations = false)]
async fn a_client_that_is_gone_before_the_answer_still_has_its_run(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let (run, reply, start) = chat.first_run("quick", "Hello");
    let body = start.to_string();
    let path = format!("/v1/runs/{run}");
    let (sealed, _) = device
        .seal("PUT", &path, body.as_bytes(), SystemTime::now())
        .await;
    // The outer answer begins before the inner one exists. Drop it there.
    drop(device.post(sealed).await);
    until("the model is called", || replies(&upstream) == 1).await;
    assert_eq!(device.ended(run).await["state"], "done");
    assert_eq!(text_of(&chat.read(&device, reply).await), words(5));
}

#[sqlx::test(migrations = false)]
async fn a_double_start_on_two_instances_calls_the_model_once(pool: PgPool) {
    let (upstream, _home, first) = setup(&pool).await;
    let elsewhere = Instance::start(&upstream, &pool).await;
    let second = first.at(elsewhere.address).await;
    for _ in 0..5 {
        let before = replies(&upstream);
        let chat = ChatOnDevice::new(&first);
        let (run, _, start) = chat.first_run("quick", "Hello");
        let path = format!("/v1/runs/{run}");
        let (a, b) = tokio::join!(first.put(&path, &start), second.put(&path, &start));
        let mut statuses = [a.status, b.status];
        statuses.sort_unstable();
        assert_eq!(statuses, [200, 201]);
        assert_eq!(a.json().await["instance"], b.json().await["instance"]);
        first.ended(run).await;
        // Nor does a late repetition.
        assert_eq!(second.put(&path, &start).await.status, 200);
        assert_eq!(replies(&upstream), before + 1);
    }
}

#[sqlx::test(migrations = false)]
async fn another_instance_names_the_one_that_holds_a_run(pool: PgPool) {
    let (upstream, _home, holder) = setup(&pool).await;
    let elsewhere = Instance::start(&upstream, &pool).await;
    let other = holder.at(elsewhere.address).await;
    let (run, _, start) = ChatOnDevice::new(&holder).first_run("slow", "Hello");
    holder.put(&format!("/v1/runs/{run}"), &start).await;
    for answer in [
        other.follow(run, 0).await,
        other
            .send("POST", &format!("/v1/runs/{run}/cancel"), b"")
            .await,
    ] {
        assert_eq!(answer.status, 421);
        let refusal = answer.json().await;
        assert_eq!(refusal["error"]["kind"], "wrongInstance");
        assert_eq!(refusal["run"]["instance"], holder.instance);
    }
    let end = other.ended(run).await;
    assert_eq!(end["state"], "done");
    let events = other.follow(run, 7).await.events().await;
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["cursor"], 8);
    assert_eq!(events[0]["event"]["state"], "done");
    assert!(events[0]["event"]["revision"].as_i64().unwrap() > 1);
}

#[sqlx::test(migrations = false)]
async fn cancel_stops_the_model_and_keeps_the_text(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let (run, reply, start) = chat.first_run("endless", "Hello");
    device.put(&format!("/v1/runs/{run}"), &start).await;
    let mut events = device.follow(run, 0).await;
    while events.event().await.unwrap()["cursor"].as_i64().unwrap() < 5 {}
    let cancelled = device
        .send("POST", &format!("/v1/runs/{run}/cancel"), b"")
        .await;
    assert_eq!(cancelled.status, 200);
    assert_eq!(cancelled.json().await["state"], "stopped");
    until("the gateway sees the connection close", || {
        upstream.calls.lock().unwrap().abandoned == 1
    })
    .await;
    let last = events.events().await.pop().unwrap();
    assert_eq!(last["event"]["type"], "end");
    assert_eq!(last["event"]["state"], "stopped");
    let stored = chat.read(&device, reply).await;
    assert_eq!(stored["status"], "stopped");
    assert!(text_of(&stored).starts_with(&words(3)));
}

#[sqlx::test(migrations = false)]
async fn an_id_cancelled_before_its_start_never_calls_the_model(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let (run, _, start) = ChatOnDevice::new(&device).first_run("quick", "Hello");
    let cancelled = device
        .send("POST", &format!("/v1/runs/{run}/cancel"), b"")
        .await;
    assert_eq!(cancelled.json().await["state"], "stopped");
    let started = device.put(&format!("/v1/runs/{run}"), &start).await;
    assert_eq!(started.status, 200);
    assert_eq!(started.json().await["state"], "stopped");
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(replies(&upstream), 0);
}

#[sqlx::test(migrations = false)]
async fn a_killed_instance_leaves_an_interrupted_reply(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let doomed = Instance::start(&upstream, &pool).await;
    let there = device.at(doomed.address).await;
    let chat = ChatOnDevice::new(&device);
    let (run, reply, start) = chat.first_run("endless", "Hello");
    assert_eq!(
        there.put(&format!("/v1/runs/{run}"), &start).await.status,
        201
    );
    let mut events = there.follow(run, 0).await;
    while events.event().await.unwrap()["cursor"].as_i64().unwrap() < 30 {}
    drop(doomed);

    assert_eq!(device.ended(run).await["state"], "interrupted");
    let end = device.follow(run, 30).await.events().await;
    assert_eq!(end[0]["event"]["state"], "interrupted");
    // The text up to the last save is there, and nothing was sent again.
    assert!(text_of(&chat.read(&device, reply).await).starts_with(&words(10)));
    assert_eq!(replies(&upstream), 1);
    // The chat takes the next message.
    let mut again = start;
    again["store"].as_object_mut().unwrap().remove("new_chat");
    again["store"]["records"] = json!([]);
    again["store"]["reply"]["record_id"] = json!(Uuid::now_v7());
    again["model"] = "quick".into();
    let next = device
        .put(&format!("/v1/runs/{}", Uuid::now_v7()), &again)
        .await;
    assert_eq!(next.status, 201);
}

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
    let config = config(listener.local_addr().unwrap(), &upstream, timing);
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
    let child = tokio::process::Command::new(std::env::current_exe().unwrap())
        .args(["--ignored", "--exact", "an_instance_of_its_own"])
        .env("LISTEN", address.to_string())
        .env("STOP_WITHIN", stop_within.to_string())
        .env("DATABASE_URL", database_url(pool).await)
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
    let ended = tokio::time::timeout(Duration::from_secs(30), child.wait());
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
    let started = device.put(&format!("/v1/runs/{run}"), &start).await;
    assert_eq!(started.status, 201);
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
    // The reply takes 2 s, and the process would give it 1 s.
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

#[sqlx::test(migrations = false)]
async fn a_lost_stream_goes_on_after_its_cursor(pool: PgPool) {
    let (_, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let (run, reply, start) = chat.first_run("slow", "Hello");
    device.put(&format!("/v1/runs/{run}"), &start).await;
    let mut text = String::new();
    let mut cursor = 0;
    // Reads a few events per connection, as on a bad network.
    'run: loop {
        let mut stream = device.follow(run, cursor).await;
        for _ in 0..12 {
            let item = stream.event().await.unwrap();
            assert!(item["cursor"].as_u64().unwrap() > cursor);
            cursor = item["cursor"].as_u64().unwrap();
            match item["event"]["type"].as_str().unwrap() {
                "snapshot" => text = text_of(&item["event"]),
                "text" => text += item["event"]["text"].as_str().unwrap(),
                "end" => break 'run,
                _ => {}
            }
        }
    }
    assert_eq!(text, words(100));
    let stored = chat.read(&device, reply).await;
    assert_eq!(text_of(&stored), text);
    assert_eq!(stored["run"]["cursor"], cursor);
}

#[sqlx::test(migrations = false)]
async fn a_reply_is_continued_from_the_revision_the_client_names(pool: PgPool) {
    let (_, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let (run, reply, mut start) = chat.first_run("quick", "Hello");
    device.put(&format!("/v1/runs/{run}"), &start).await;
    device.ended(run).await;
    // A later client adds a part this version does not know.
    let stored = chat.stored(&device, reply).await;
    let revision = stored["revision"].as_i64().unwrap() + 1;
    let mut content = chat.open(&stored).unwrap();
    let later = json!({ "type": "later", "kept": true });
    content["value"]["parts"]
        .as_array_mut()
        .unwrap()
        .insert(0, later.clone());
    let write = json!({ "revision": revision, "ciphertext": chat.seal(reply, revision, &content) });
    let path = format!("/v1/chats/{}/records/{reply}", chat.id);
    assert_eq!(device.put(&path, &write).await.status, 204);

    let store = start["store"].as_object_mut().unwrap();
    store.remove("new_chat");
    store.insert("records".into(), json!([]));
    store["reply"]["append"] = true.into();
    store["reply"]["base_revision"] = (revision - 1).into();
    let second = Uuid::now_v7();
    let stale = device.put(&format!("/v1/runs/{second}"), &start).await;
    assert_eq!(stale.status, 409);
    assert_eq!(stale.json().await["current"]["revision"], revision);

    start["store"]["reply"]["base_revision"] = revision.into();
    assert_eq!(
        device
            .put(&format!("/v1/runs/{second}"), &start)
            .await
            .status,
        201
    );
    device.ended(second).await;
    let continued = chat.read(&device, reply).await;
    assert_eq!(continued["parts"][0], later);
    assert_eq!(text_of(&continued), words(5).repeat(2));
    assert_eq!(continued["responses"].as_array().unwrap().len(), 2);
}

#[sqlx::test(migrations = false)]
async fn only_the_service_writes_a_reply_in_progress(pool: PgPool) {
    let (_, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let (run, reply, start) = chat.first_run("endless", "Hello");
    device.put(&format!("/v1/runs/{run}"), &start).await;
    let write = json!({ "revision": 2, "ciphertext": chat.seal(reply, 2, &json!({})) });
    let path = format!("/v1/chats/{}/records/{reply}", chat.id);
    assert_eq!(
        device.put(&path, &write).await.json().await["error"]["kind"],
        "busy"
    );
    // A second run in the same chat has to wait too.
    let (other, _, mut start) = chat.first_run("quick", "Hello");
    start["store"].as_object_mut().unwrap().remove("new_chat");
    let refused = device.put(&format!("/v1/runs/{other}"), &start).await;
    assert_eq!(refused.json().await["error"]["kind"], "busy");
}

#[sqlx::test(migrations = false)]
async fn a_failed_model_call_keeps_its_text_and_repeats_no_upstream_text(pool: PgPool) {
    let (_, _home, device) = setup(&pool).await;
    for (model, kind, text) in [
        ("broken", "service", words(5)),
        ("poor", "quota", String::new()),
    ] {
        let chat = ChatOnDevice::new(&device);
        let (run, reply, start) = chat.first_run(model, "Hello");
        device.put(&format!("/v1/runs/{run}"), &start).await;
        let end = device.ended(run).await;
        assert_eq!(end["state"], "failed");
        assert_eq!(end["error"], kind);
        let stored = chat.read(&device, reply).await;
        assert_eq!(stored["status"], "error");
        assert_eq!(stored["error"]["kind"], kind);
        assert!(!stored["error"].to_string().contains("PLANTED"));
        assert_eq!(text_of(&stored), text);
    }
}

#[sqlx::test(migrations = false)]
async fn a_reply_says_how_the_model_finished(pool: PgPool) {
    let (_, _home, device) = setup(&pool).await;
    for (reason, state, truncated, told) in [
        ("stop", "done", false, None),
        ("length", "done", true, None),
        ("content_filter", "done", false, Some("content_filter")),
        ("a_new_reason", "done", false, Some("a_new_reason")),
        ("error", "failed", false, None),
    ] {
        let chat = ChatOnDevice::new(&device);
        let (run, reply, start) = chat.first_run(&format!("finish:{reason}"), "Hello");
        device.put(&format!("/v1/runs/{run}"), &start).await;
        let events = device.follow(run, 0).await.events().await;
        let event = |kind: &str| {
            events
                .iter()
                .map(|item| &item["event"])
                .find(|event| event["type"] == kind)
        };
        assert_eq!(event("end").unwrap()["state"], state, "{reason}");
        let stored = chat.read(&device, reply).await;
        // The text stays whatever the reason.
        assert_eq!(text_of(&stored), words(5), "{reason}");
        assert_eq!(stored["finishReason"].as_str(), told);
        assert_eq!(stored["truncated"] == true, truncated);
        if state == "failed" {
            assert_eq!(event("finish"), None);
            assert_eq!(stored["error"]["kind"], "service");
        } else {
            let finish = event("finish").unwrap();
            assert_eq!(finish["reason"].as_str(), told);
            assert_eq!(finish["truncated"], truncated);
            assert_eq!(
                event("end").unwrap()["usage"],
                stored["responses"][0]["usage"]
            );
            assert_eq!(event("end").unwrap()["usage"]["outputTokens"], 7);
        }
    }
}

#[sqlx::test(migrations = false)]
async fn moved_or_edited_ciphertext_fails(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let (run, reply, start) = chat.first_run("quick", "Hello");
    device.put(&format!("/v1/runs/{run}"), &start).await;
    device.ended(run).await;
    let stored = chat.stored(&device, reply).await;
    assert!(chat.open(&stored).is_some());
    let mut elsewhere = stored.clone();
    elsewhere["id"] = json!(Uuid::now_v7());
    assert!(chat.open(&elsewhere).is_none());
    let mut older = stored.clone();
    older["revision"] = 1.into();
    assert!(chat.open(&older).is_none());

    // The operator edits the stored reply: the service refuses to go on with it.
    sqlx::query("update records set ciphertext = set_byte(ciphertext, 40, get_byte(ciphertext, 40) # 1) where id = $1")
        .bind(reply)
        .execute(&pool)
        .await
        .unwrap();
    let edited = chat.stored(&device, reply).await;
    assert!(chat.open(&edited).is_none());
    let mut next = start.clone();
    let store = next["store"].as_object_mut().unwrap();
    store.remove("new_chat");
    store.insert("records".into(), json!([]));
    store["reply"]["append"] = true.into();
    store["reply"]["base_revision"] = edited["revision"].clone();
    let refused = device
        .put(&format!("/v1/runs/{}", Uuid::now_v7()), &next)
        .await;
    assert_eq!(refused.status, 400);

    // A message sealed for another place never becomes part of a chat.
    let (run, _, mut start) = ChatOnDevice::new(&device).first_run("quick", "Hello");
    start["store"]["records"][0]["id"] = json!(Uuid::now_v7());
    assert_eq!(
        device.put(&format!("/v1/runs/{run}"), &start).await.status,
        400
    );
    assert_eq!(replies(&upstream), 1);
}

#[sqlx::test(migrations = false)]
async fn two_devices_converge(pool: PgPool) {
    let (upstream, _home, laptop) = setup(&pool).await;
    let elsewhere = Instance::start(&upstream, &pool).await;
    let phone = laptop.at(elsewhere.address).await;
    let chat = ChatOnDevice::new(&laptop);
    let chat_path = format!("/v1/chats/{}", chat.id);
    let summary = format!("{chat_path}/records/{}", chat.id);
    let write = |revision: i64, title: &str| json!({ "revision": revision, "ciphertext": chat.seal(chat.id, revision, &json!({ "title": title })) });

    // The phone waits at the other instance and hears of the new chat at once. More
    // pages may wait than requests may be at work.
    let wait = |device: &Device| {
        let device = device.clone();
        tokio::spawn(async move { device.changes("wait=30").await })
    };
    let waiting = wait(&phone);
    let mut pages = Vec::new();
    for _ in 0..5 {
        pages.push(wait(&laptop));
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(laptop.put(&chat_path, &chat.created()).await.status, 204);
    let heard = tokio::time::timeout(Duration::from_secs(5), waiting)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(heard["chats"][0]["id"], chat.id.to_string());
    for page in pages {
        assert_eq!(page.await.unwrap(), heard);
    }

    // Both write the same revision: one is told, merges and writes the next.
    let (first, second) = (write(1, "laptop"), write(1, "phone"));
    let (a, b) = tokio::join!(laptop.put(&summary, &first), phone.put(&summary, &second));
    let mut statuses = [a.status, b.status];
    statuses.sort_unstable();
    assert_eq!(statuses, [204, 409]);
    let refusal = if a.status == 409 { a } else { b }.json().await;
    assert!(chat.open(&refusal["current"]).is_some());
    assert_eq!(phone.put(&summary, &write(2, "merged")).await.status, 204);
    let (seen, also) = (laptop.changes("").await, phone.changes("").await);
    assert_eq!(seen, also);
    assert_eq!(chat.open(&seen["records"][0]).unwrap()["title"], "merged");

    // A deletion on one device reaches the other and leaves no content.
    let blob = format!("{chat_path}/blobs/{}", Uuid::now_v7());
    assert_eq!(laptop.send("PUT", &blob, b"sealed image").await.status, 204);
    assert_eq!(phone.get(&blob).await.bytes().await, b"sealed image");
    assert_eq!(laptop.send("DELETE", &chat_path, b"").await.status, 204);
    let after = phone.changes(&format!("after={}", seen["cursor"])).await;
    assert_eq!(after["chats"][0]["deleted"], true);
    assert!(after["chats"][0].get("wrapped_key").is_none());
    let left: i64 = sqlx::query_scalar(
        "select (select count(*) from records) + (select count(*) from blobs) + (select sum(stored_bytes)::bigint from vaults)
           - (select sum(octet_length(wrapped)) from key_wraps)",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(left, 0);
    assert_eq!(phone.put(&summary, &write(3, "back")).await.status, 404);
    assert_eq!(phone.put(&chat_path, &chat.created()).await.status, 409);
}

#[sqlx::test(migrations = false)]
async fn deleting_a_chat_stops_its_run_on_another_instance(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let elsewhere = Instance::start(&upstream, &pool).await;
    let other = device.at(elsewhere.address).await;
    let chat = ChatOnDevice::new(&device);
    let (run, _, start) = chat.first_run("endless", "Hello");
    device.put(&format!("/v1/runs/{run}"), &start).await;
    // The model is being called.
    device.follow(run, 0).await.event().await.unwrap();
    let deleted = other
        .send("DELETE", &format!("/v1/chats/{}", chat.id), b"")
        .await;
    assert_eq!(deleted.status, 204);
    until("the model stops", || {
        upstream.calls.lock().unwrap().abandoned == 1
    })
    .await;
    let records: i64 = sqlx::query_scalar("select count(*) from records")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(records, 0);
}

#[sqlx::test(migrations = false)]
async fn nothing_of_a_deleted_chat_can_be_followed(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let elsewhere = Instance::start(&upstream, &pool).await;
    let other = device.at(elsewhere.address).await;
    for model in ["quick", "endless"] {
        let chat = ChatOnDevice::new(&device);
        let (run, _, start) = chat.first_run(model, "Hello");
        device.put(&format!("/v1/runs/{run}"), &start).await;
        if model == "quick" {
            device.ended(run).await;
        }
        let mut follower = device.follow(run, 0).await;
        let first = follower.event().await.unwrap();
        assert_ne!(first["event"]["type"], "end");
        let path = format!("/v1/chats/{}", chat.id);
        assert_eq!(other.send("DELETE", &path, b"").await.status, 204);
        // At once, whether or not the instance has heard of it.
        let events = device.follow(run, 0).await.events().await;
        assert_eq!(events.len(), 1, "{model}: {events:?}");
        assert_eq!(events[0]["event"]["type"], "end");
        // Who was reading is told that it is over.
        let rest = tokio::time::timeout(Duration::from_secs(5), follower.events());
        let last = rest.await.expect("the follower ends").pop().unwrap();
        assert_eq!(last["event"]["type"], "end");
    }
}

#[sqlx::test(migrations = false)]
async fn deleting_a_vault_tells_every_instance(pool: PgPool) {
    let (_upstream, _home, device) = setup(&pool).await;
    let mut listener = PgListener::connect_with(&pool).await.unwrap();
    listener.listen("chat_vault_changed").await.unwrap();
    let deleted = device.send("DELETE", "/v1/vault", b"").await;
    assert_eq!(deleted.status, 204);
    let told = tokio::time::timeout(Duration::from_secs(5), listener.recv()).await;
    let told = told.expect("the instances are told").unwrap();
    assert_eq!(told.payload(), device.vault.to_string());
}

#[sqlx::test(migrations = false)]
async fn a_run_whose_lease_ran_out_writes_nothing_more(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let (run, reply, start) = chat.first_run("endless", "Hello");
    device.put(&format!("/v1/runs/{run}"), &start).await;
    // The model is being called.
    device.follow(run, 0).await.event().await.unwrap();
    // As after a pause of the whole machine. A device may write from now on.
    let revision: i64 = sqlx::query_scalar(
        "with expired as (update runs set lease_until = now() - interval '1 second')
         select revision from records where id = $1",
    )
    .bind(reply)
    .fetch_one(&pool)
    .await
    .unwrap();
    let mut stored = revision;
    let path = format!("/v1/chats/{}/records/{reply}", chat.id);
    let mine = json!({ "version": 1, "value": { "mine": true } });
    loop {
        // A save may have been under way.
        let next = stored + 1;
        let write = json!({ "revision": next, "ciphertext": chat.seal(reply, next, &mine) });
        let answer = device.put(&path, &write).await;
        if answer.status == 204 {
            break;
        }
        stored = answer.json().await["current"]["revision"].as_i64().unwrap();
    }
    until("the model stops", || {
        upstream.calls.lock().unwrap().abandoned == 1
    })
    .await;
    assert_eq!(device.ended(run).await["state"], "interrupted");
    let end = device.follow(run, 0).await.events().await.pop().unwrap();
    assert_eq!(end["event"]["state"], "interrupted");
    assert_eq!(chat.read(&device, reply).await["mine"], true);
}

#[sqlx::test(migrations = false)]
async fn a_start_that_waits_longer_than_a_lease_still_holds_one(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let (run, _, start) = ChatOnDevice::new(&device).first_run("quick", "Hello");
    let mut busy = pool.begin().await.unwrap();
    sqlx::query("select from vaults for update")
        .execute(&mut *busy)
        .await
        .unwrap();
    let path = format!("/v1/runs/{run}");
    let release = async {
        tokio::time::sleep(quick_timing().lease + Duration::from_millis(500)).await;
        busy.commit().await.unwrap();
    };
    let (started, ()) = tokio::join!(device.put(&path, &start), release);
    assert_eq!(started.status, 201);
    assert_eq!(device.ended(run).await["state"], "done");
    assert_eq!(replies(&upstream), 1);
}

#[sqlx::test(migrations = false)]
async fn a_run_that_lost_its_lease_calls_no_model(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    // As if the instance had paused between the commit and the call.
    for statement in [
        "create function pause() returns trigger language plpgsql as
         $$ begin new.lease_until := clock_timestamp() - interval '1 second'; return new; end $$",
        "create trigger pause before insert on runs for each row execute function pause()",
    ] {
        sqlx::query(statement).execute(&pool).await.unwrap();
    }
    let (run, _, start) = ChatOnDevice::new(&device).first_run("quick", "Hello");
    device.put(&format!("/v1/runs/{run}"), &start).await;
    assert_eq!(device.ended(run).await["state"], "interrupted");
    device.follow(run, 0).await.events().await;
    assert_eq!(replies(&upstream), 0);
}

#[sqlx::test(migrations = false)]
async fn a_run_needs_a_chat_that_exists(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let path = format!("/v1/chats/{}", chat.id);
    let (run, _, mut start) = chat.first_run("quick", "Hello");
    let store = start["store"].as_object_mut().unwrap();
    store.remove("new_chat");
    store.insert("records".into(), json!([]));
    let run = format!("/v1/runs/{run}");
    assert_eq!(device.put(&run, &start).await.status, 404);
    device.put(&path, &chat.created()).await;
    device.send("DELETE", &path, b"").await;
    assert_eq!(device.put(&run, &start).await.status, 404);
    let rows: i64 =
        sqlx::query_scalar("select (select count(*) from records) + (select count(*) from runs)")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!((rows, replies(&upstream)), (0, 0));
}

#[sqlx::test(migrations = false)]
async fn limits_hold_for_runs_too(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let start_run = async |start: &Value| {
        let answer = device
            .put(&format!("/v1/runs/{}", Uuid::now_v7()), start)
            .await;
        (answer.status, answer.json().await["error"]["kind"].clone())
    };
    // A temporary reply that would stay in memory.
    let part = json!({ "type": "text", "text": "x".repeat(1024 * 1024) });
    let temporary = json!({
        "model": "quick",
        "messages": [{ "role": "user", "content": "Hello" }],
        "parts": [part],
    });
    assert_eq!(start_run(&temporary).await, (413, json!("tooLarge")));
    let named = json!({ "model": "m".repeat(257), "messages": temporary["messages"] });
    assert_eq!(start_run(&named).await, (400, json!("invalidRequest")));
    // Only runs and blobs may be large.
    let large = vec![b' '; 5 * 1024 * 1024];
    let record = format!("/v1/chats/{}/records/{}", Uuid::now_v7(), Uuid::now_v7());
    assert_eq!(device.send("PUT", &record, &large).await.status, 413);
    let run = format!("/v1/runs/{}", Uuid::now_v7());
    assert_eq!(device.send("PUT", &run, &large).await.status, 400);
    // More records than belong to one message.
    let (_, _, mut many) = ChatOnDevice::new(&device).first_run("quick", "Hello");
    let record = many["store"]["records"][0].clone();
    many["store"]["records"] = json!(vec![record; 33]);
    assert_eq!(start_run(&many).await, (413, json!("tooLarge")));
    // A wrapped key of any size.
    let chat = ChatOnDevice::new(&device);
    let (_, _, mut start) = chat.first_run("quick", "Hello");
    start["store"]["new_chat"]["wrapped_key"] = json!(BASE64.encode([1; 2000]));
    assert_eq!(start_run(&start).await, (400, json!("invalidRequest")));
    // No model is called for a reply that could not be stored.
    let (_, _, start) = chat.first_run("quick", "Hello");
    sqlx::query("update vaults set stored_bytes = 2147483648 - 1000000")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(start_run(&start).await, (413, json!("storageFull")));
    assert_eq!(replies(&upstream), 0);
    sqlx::query("update vaults set stored_bytes = 0")
        .execute(&pool)
        .await
        .unwrap();

    // Keys count as stored, and are taken off again.
    let stored_bytes = async || {
        let vault = device.get("/v1/vault").await.json().await;
        vault["stored_bytes"].as_i64().unwrap()
    };
    let other = format!("/v1/chats/{}", Uuid::now_v7());
    device.put(&other, &chat.created()).await;
    assert_eq!(stored_bytes().await, 60);
    // What is small counts as much as it takes to store it.
    let small = json!({ "revision": 1, "ciphertext": "AAAA" });
    let record = format!("{other}/records/{}", Uuid::now_v7());
    assert_eq!(device.put(&record, &small).await.status, 204);
    let blob = format!("{other}/blobs/{}", Uuid::now_v7());
    assert_eq!(device.send("PUT", &blob, b"small").await.status, 204);
    assert_eq!(stored_bytes().await, 60 + 2 * 4096);
    assert_eq!(device.send("DELETE", &blob, b"").await.status, 204);
    assert_eq!(stored_bytes().await, 60 + 4096);
    device.send("DELETE", &other, b"").await;
    assert_eq!(stored_bytes().await, 0);

    // A reply is cut off where its record is full, however it is written.
    let (run, reply, start) = chat.first_run("noisy", "Hello");
    device.put(&format!("/v1/runs/{run}"), &start).await;
    device.ended(run).await;
    let sealed = chat.stored(&device, reply).await;
    let size = sealed["ciphertext"].as_str().unwrap().len() / 4 * 3;
    assert!((300_000..1024 * 1024).contains(&size), "{size}");
    assert_eq!(chat.open(&sealed).unwrap()["value"]["truncated"], true);
}

/// Starts a run without a chat. Its id, and the status and kind of the answer.
async fn start(device: &Device, model: &str) -> (Uuid, u16, Value) {
    let content = json!([{ "role": "user", "content": "Hello" }]);
    let run = Uuid::now_v7();
    let start = json!({ "model": model, "messages": content });
    let answer = device.put(&format!("/v1/runs/{run}"), &start).await;
    let status = answer.status;
    (run, status, answer.json().await["error"]["kind"].clone())
}

/// Stops a run that never was.
async fn stop_unknown(device: &Device) -> u16 {
    let path = format!("/v1/runs/{}/cancel", Uuid::now_v7());
    device.send("POST", &path, b"").await.status
}

#[sqlx::test(migrations = false)]
async fn a_vault_has_so_many_runs(pool: PgPool) {
    let (_upstream, _home, device) = setup(&pool).await;
    let mut runs = Vec::new();
    for _ in 0..4 {
        let (run, status, _) = start(&device, "endless").await;
        assert_eq!(status, 201);
        runs.push(run);
    }
    let (_, status, kind) = start(&device, "endless").await;
    assert_eq!((status, kind), (409, json!("busy")));
    // Who hears that a run is over may start the next.
    let path = format!("/v1/runs/{}/cancel", runs[3]);
    assert_eq!(device.send("POST", &path, b"").await.status, 200);
    assert_eq!(start(&device, "quick").await.1, 201);
    // Five were started. Ids that were stopped before their start count too.
    for number in 5..20 {
        assert_eq!(stop_unknown(&device).await, 200, "{number}");
    }
    assert_eq!(stop_unknown(&device).await, 429);
}

#[sqlx::test(migrations = false)]
async fn who_keeps_vaults_busy_keeps_nobody_else_waiting(pool: PgPool) {
    let (_upstream, _home, bob) = setup(&pool).await;
    let begin = async |device: &Device, model: &str| {
        let chat = ChatOnDevice::new(device);
        let (run, reply, start) = chat.first_run(model, "Hello");
        let started = device.put(&format!("/v1/runs/{run}"), &start).await;
        assert_eq!(started.status, 201);
        (chat, run, reply)
    };
    // More vaults than there are connections to save replies, and with three
    // requests for each, more than there are for requests.
    let mut others = Vec::new();
    for number in 0..9 {
        let credential = format!("sk-other-{number}");
        let other = Device::new(&bob.instance, "redpill", &credential).await;
        other.make_vault().await;
        begin(&other, "endless").await;
        others.push(other);
    }
    // As long changes would: the vaults are locked, and so are their runs.
    let mut busy = pool.begin().await.unwrap();
    for locked in ["vaults where id <> $1", "runs where vault_id <> $1"] {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "select from {locked} for update"
        )))
        .bind(bob.vault)
        .execute(&mut *busy)
        .await
        .unwrap();
    }
    let waiting: Vec<_> = others
        .iter()
        .flat_map(|other| vec![other.clone(); 5])
        .map(|other| {
            tokio::spawn(async move {
                let chat = ChatOnDevice::new(&other);
                let path = format!("/v1/chats/{}", chat.id);
                let answer = other.put(&path, &chat.created()).await;
                (answer.status, answer.json().await)
            })
        })
        .collect();
    tokio::time::sleep(Duration::from_millis(300)).await;
    let began = Instant::now();
    let (chat, his, reply) = begin(&bob, "slow").await;
    let ended = bob.follow(his, 0).await.events().await;
    assert_eq!(ended.last().unwrap()["event"]["state"], "done");
    assert!(began.elapsed() < Duration::from_secs(4));
    assert_eq!(text_of(&chat.read(&bob, reply).await), words(100));
    // Longer than a lease lasts, and than anybody waits for a connection.
    let (chat, his, reply) = begin(&bob, "slow").await;
    while began.elapsed() < Duration::from_secs(6) {
        let asked = Instant::now();
        let chat = ChatOnDevice::new(&bob);
        let path = format!("/v1/chats/{}", chat.id);
        assert_eq!(bob.put(&path, &chat.created()).await.status, 204);
        assert!(asked.elapsed() < Duration::from_secs(1));
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(bob.ended(his).await["state"], "done");
    assert_eq!(text_of(&chat.read(&bob, reply).await), words(100));
    // Theirs are told to come back, before the vaults are free.
    for waited in waiting {
        let (status, answer) = waited.await.unwrap();
        assert!([429, 503].contains(&status), "{status}");
        assert_eq!(answer["error"]["retry_after"], 5);
    }
    busy.rollback().await.unwrap();
    assert_eq!(others[0].get("/v1/vault").await.status, 200);
}

#[sqlx::test(migrations = false)]
async fn who_stole_a_sign_in_key_keeps_its_owner_from_nothing(pool: PgPool) {
    let (_upstream, _home, owner) = setup(&pool).await;
    let image = vec![7; 10 * 1024 * 1024];
    let store_image = async |device: &Device| {
        let chat = ChatOnDevice::new(device);
        let path = format!("/v1/chats/{}", chat.id);
        assert_eq!(device.put(&path, &chat.created()).await.status, 204);
        let blob = format!("{path}/blobs/{}", Uuid::now_v7());
        assert_eq!(device.send("PUT", &blob, &image).await.status, 204);
        blob
    };
    let owned = store_image(&owner).await;
    let stranger = Device::new(&owner.instance, "redpill", "sk-stranger").await;
    stranger.make_vault().await;
    // Whoever has the key may make a vault, and then shows a secret like anybody.
    let thief = owner.with_other_vault([3; 32]);
    thief.make_vault().await;
    let own = store_image(&thief).await;
    for _ in 0..4 {
        assert_eq!(start(&thief, "endless").await.1, 201);
    }
    assert_eq!(start(&thief, "endless").await.2, "busy");
    while stop_unknown(&thief).await == 200 {}
    let mut unread = Vec::new();
    loop {
        let answer = thief.get(&own).await;
        if answer.status != 200 {
            break;
        }
        unread.push(answer);
    }
    // Everything else waits for one of these rows, or for a turn.
    let mut busy = pool.begin().await.unwrap();
    for locked in ["people where $1::uuid is not null", "vaults where id = $1"] {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "select from {locked} for update"
        )))
        .bind(thief.vault)
        .execute(&mut *busy)
        .await
        .unwrap();
    }
    let waiting: Vec<_> = (0..80)
        .map(|number| {
            let only_key = thief_of(&owner).with_other_vault([4; 32]);
            let thief = thief.clone();
            tokio::spawn(async move {
                let answer = if number % 2 == 0 {
                    only_key.try_vault().await
                } else {
                    let chat = ChatOnDevice::new(&thief);
                    let path = format!("/v1/chats/{}", chat.id);
                    thief.put(&path, &chat.created()).await
                };
                answer.status
            })
        })
        .collect();
    tokio::time::sleep(Duration::from_millis(300)).await;
    let served = async |device: &Device| {
        let asked = Instant::now();
        assert_eq!(device.get("/v1/vault").await.status, 200);
        assert_eq!(start(device, "quick").await.1, 201);
        assert_eq!(stop_unknown(device).await, 200);
        asked.elapsed()
    };
    // As fast as somebody whose key was not stolen, on this machine and now.
    let (owned_in, usual) = tokio::join!(served(&owner), served(&stranger));
    assert!(owned_in < usual + Duration::from_secs(2));
    assert!(owner.get(&owned).await.bytes().await == image);
    for waited in waiting {
        assert!([409, 429, 503].contains(&waited.await.unwrap()));
    }
}

#[sqlx::test(migrations = false)]
async fn answers_that_nobody_reads_are_counted(pool: PgPool) {
    let (_upstream, _home, alice) = setup(&pool).await;
    let chat = ChatOnDevice::new(&alice);
    let path = format!("/v1/chats/{}", chat.id);
    alice.put(&path, &chat.created()).await;
    let blob = format!("{path}/blobs/{}", Uuid::now_v7());
    let image = vec![7; 10 * 1024 * 1024];
    assert_eq!(alice.send("PUT", &blob, &image).await.status, 204);
    let mut unread = Vec::new();
    let refused = loop {
        let answer = alice.get(&blob).await;
        if answer.status != 200 {
            break answer;
        }
        unread.push(answer);
        assert!(unread.len() < 20, "nothing is counted");
    };
    assert_eq!(refused.status, 429);
    assert_eq!(unread.len(), 12);
    // What is read is no longer counted.
    let read = unread.pop().unwrap().bytes().await;
    assert!(read == image);
    assert_eq!(alice.get(&blob).await.bytes().await.len(), image.len());
}

#[sqlx::test(migrations = false)]
async fn a_message_that_is_nested_too_deep_starts_nothing(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let (run, _, start) = ChatOnDevice::new(&device).first_run("quick", "Hello");
    let path = format!("/v1/runs/{run}");
    let nested = format!("{}{}", "[".repeat(200), "]".repeat(200));
    for messages in [
        format!(r#"[{{"role":"user","content":{nested}}}]"#),
        r#"[{"content":"no role"}]"#.into(),
        "[]".into(),
        "{}".into(),
    ] {
        let body = start
            .to_string()
            .replace(&start["messages"].to_string(), &messages);
        assert_eq!(device.send("PUT", &path, body.as_bytes()).await.status, 400);
    }
    assert_eq!(device.get(&path).await.status, 404);
    assert_eq!(replies(&upstream), 0);
    // The id is still good, and once known it is answered whatever comes with it.
    assert_eq!(device.put(&path, &start).await.status, 201);
    assert_eq!(device.put(&path, &json!("nonsense")).await.status, 200);
}

/// Every copy of a value that has one member more, in one of its objects.
fn with_one_more(value: &Value) -> Vec<Value> {
    let mut copies = Vec::new();
    match value {
        Value::Object(members) => {
            let mut more = members.clone();
            more.insert("later".into(), true.into());
            copies.push(more.into());
            for (name, member) in members {
                for changed in with_one_more(member) {
                    let mut copy = members.clone();
                    copy.insert(name.clone(), changed);
                    copies.push(copy.into());
                }
            }
        }
        Value::Array(items) => {
            for (at, item) in items.iter().enumerate() {
                for changed in with_one_more(item) {
                    let mut copy = items.clone();
                    copy[at] = changed;
                    copies.push(copy.into());
                }
            }
        }
        _ => {}
    }
    copies
}

#[sqlx::test(migrations = false)]
async fn what_the_service_does_not_know_is_refused(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let (run, record, mut start) = chat.first_run("quick", "Hello");
    // What a message holds is the gateway's.
    let messages = start.as_object_mut().unwrap().remove("messages").unwrap();
    let next = device.with_key(Some([8; 32]), 2);
    let other = device.with_other_vault([6; 32]);
    let rotation = json!({
        "access_verifier": next.access_verifier(),
        "wraps": [wrap("recovery", b"removal")],
        "chat_keys": {},
    });
    let wrapped = wrap("passkey", b"removal");
    let wrap_path = format!("/v1/keys/1/wraps/{}", wrapped["id"].as_str().unwrap());
    let chat_path = format!("/v1/chats/{}", chat.id);
    let requests = [
        ("PUT", format!("/v1/runs/{run}"), start),
        (
            "PUT",
            format!("/v1/vaults/{}", other.vault),
            other.new_vault(&json!([device.vault])),
        ),
        ("PUT", "/v1/keys/2".into(), rotation),
        ("PUT", wrap_path.clone(), wrapped),
        (
            "DELETE",
            wrap_path,
            json!({ "removal_secret": BASE64.encode(b"removal") }),
        ),
        ("PUT", chat_path.clone(), chat.created()),
        (
            "PUT",
            format!("{chat_path}/records/{record}"),
            json!({ "revision": 1, "ciphertext": "AAAA" }),
        ),
    ];
    for (method, path, body) in &requests {
        let is_run = path.contains("/runs/");
        for mut more in with_one_more(body) {
            // The ids of chats are the names here.
            if more["chat_keys"]["later"] == true {
                continue;
            }
            if is_run {
                more["messages"] = messages.clone();
            }
            let refused = device.send(method, path, more.to_string().as_bytes()).await;
            assert_eq!(refused.status, 400, "{method} {path} {more}");
        }
    }
    for path in [
        "/v1/vaults",
        "/v1/changes",
        &format!("/v1/runs/{run}/events"),
    ] {
        assert_eq!(
            device.get(&format!("{path}?later=1")).await.status,
            400,
            "{path}"
        );
    }
    assert_eq!(replies(&upstream), 0);
    // Without it each is taken, but for the ones that follow a new key.
    for (method, path, mut body) in requests
        .into_iter()
        .filter(|request| request.1 != "/v1/keys/2")
    {
        if path.contains("/runs/") {
            body["messages"] = messages.clone();
        }
        let taken = device
            .send(method, &path, body.to_string().as_bytes())
            .await;
        assert!([201, 204, 409].contains(&taken.status), "{method} {path}");
    }
}

#[sqlx::test(migrations = false)]
async fn an_event_without_an_end_is_not_collected(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let (run, reply, start) = chat.first_run("flood", "Hello");
    device.put(&format!("/v1/runs/{run}"), &start).await;
    let end = device.ended(run).await;
    assert_eq!(
        (&end["state"], &end["error"]),
        (&json!("failed"), &json!("service"))
    );
    assert_eq!(chat.read(&device, reply).await["status"], "error");
    until("the connection closes", || {
        upstream.calls.lock().unwrap().abandoned == 1
    })
    .await;
}

#[sqlx::test(migrations = false)]
async fn keys_rotate_as_a_whole(pool: PgPool) {
    let (_, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let second = ChatOnDevice::new(&device);
    for chat in [&chat, &second] {
        let path = format!("/v1/chats/{}", chat.id);
        assert_eq!(device.put(&path, &chat.created()).await.status, 204);
    }
    let recovery = wrap("recovery", b"secret");
    let next = device.with_key(Some([7; 32]), 2);
    let verifier = next.access_verifier();
    let keys = |chat_keys: Value| json!({ "access_verifier": verifier, "wraps": [recovery], "chat_keys": chat_keys });
    let rewrapped = BASE64.encode([2; 60]);
    // A chat that is left out would be lost.
    assert_eq!(device.put("/v1/keys/2", &keys(json!({}))).await.status, 409);
    let both =
        json!({ chat.id.to_string(): rewrapped, second.id.to_string(): BASE64.encode([3; 60]) });
    let complete = keys(both);
    assert_eq!(device.put("/v1/keys/2", &complete).await.status, 204);
    // From here on only the new key opens the vault.
    assert_eq!(device.get("/v1/changes").await.status, 403);
    let device = next;
    let changes = device.changes("").await;
    let chats = changes["chats"].as_array().unwrap();
    assert_eq!(chats.len(), 2);
    for (stored, seq) in chats.iter().zip([3, 4]) {
        let first = stored["id"] == chat.id.to_string();
        let key = BASE64.encode([if first { 2 } else { 3 }; 60]);
        assert_eq!(stored["wrapped_key"], key);
        assert_eq!(
            (&stored["key_version"], &stored["seq"]),
            (&json!(2), &json!(seq))
        );
    }
    assert_eq!(changes["cursor"], 4);

    let path = format!("/v1/keys/2/wraps/{}", recovery["id"].as_str().unwrap());
    let remove = |secret: &[u8]| json!({ "removal_secret": BASE64.encode(secret) }).to_string();
    let wrong = device
        .send("DELETE", &path, remove(b"wrong").as_bytes())
        .await;
    assert_eq!(wrong.status, 403);
    let last = device
        .send("DELETE", &path, remove(b"secret").as_bytes())
        .await;
    assert_eq!(last.status, 409);
    let next = wrap("recovery", b"next");
    let next_path = format!("/v1/keys/2/wraps/{}", next["id"].as_str().unwrap());
    assert_eq!(device.put(&next_path, &next).await.status, 204);
    let removed = device
        .send("DELETE", &path, remove(b"secret").as_bytes())
        .await;
    assert_eq!(removed.status, 204);
    assert_eq!(device.vaults().await[0]["wraps"], json!([next]));
}

#[sqlx::test(migrations = false)]
async fn a_vault_always_keeps_a_way_in(pool: PgPool) {
    let (_, home, _) = setup(&pool).await;
    let device = Device::new(home.address, "redpill", "sk-bob").await;
    let make = |wraps: Value| json!({ "access_verifier": device.access_verifier(), "wraps": wraps, "seen": [] });
    let vault = format!("/v1/vaults/{}", device.vault);
    let (passkey, recovery) = (wrap("passkey", b"secret"), wrap("recovery", b"secret"));
    assert_eq!(device.put(&vault, &make(json!([]))).await.status, 400);
    assert_eq!(
        device.put(&vault, &make(json!([passkey]))).await.status,
        204
    );

    let path = |wrap: &Value| format!("/v1/keys/1/wraps/{}", wrap["id"].as_str().unwrap());
    let body = json!({ "removal_secret": BASE64.encode(b"secret") }).to_string();
    let remove = async |wrap: &Value| {
        let path = path(wrap);
        device.send("DELETE", &path, body.as_bytes()).await.status
    };
    assert_eq!(remove(&passkey).await, 409);
    assert_eq!(device.put(&path(&recovery), &recovery).await.status, 204);
    // A passkey can now go, and even with one the last recovery code cannot.
    assert_eq!(remove(&recovery).await, 409);
    assert_eq!(remove(&passkey).await, 204);
    assert_eq!(remove(&recovery).await, 409);
}

#[sqlx::test(migrations = false)]
async fn vaults_are_apart_and_need_a_sign_in_key(pool: PgPool) {
    let (upstream, _home, alice) = setup(&pool).await;
    let chat = ChatOnDevice::new(&alice);
    let (run, _, start) = chat.first_run("quick", "Hello");
    alice.put(&format!("/v1/runs/{run}"), &start).await;
    alice.ended(run).await;
    // Another user, and the same user id at the other issuer.
    for (issuer, credential) in [("redpill", "sk-bob"), ("phala", "sk-alice")] {
        let other = Device::new(&alice.instance, issuer, credential).await;
        assert_ne!(other.vault, alice.vault);
        other.make_vault().await;
        assert_eq!(other.changes("").await["records"], json!([]));
        assert_eq!(other.get(&format!("/v1/runs/{run}")).await.status, 404);
    }
    for (issuer, credential, status) in [
        ("phala", "sk-manual", 403),
        ("phala", "sk-nameless", 403),
        ("redpill", "wrong", 401),
        ("elsewhere", "sk-alice", 401),
    ] {
        let stranger = Device::stranger(&alice.instance, issuer, credential).await;
        assert_eq!(
            stranger.get("/v1/vaults").await.status,
            status,
            "{credential}"
        );
    }
    assert_eq!(alice.send("DELETE", "/v1/vault", b"").await.status, 204);
    assert_eq!(alice.get("/v1/changes").await.status, 403);
    assert!(alice.vaults().await.is_empty());
    assert_eq!(replies(&upstream), 1);
}

/// Whoever has a sign-in key, and nothing else of its user.
fn thief_of(device: &Device) -> Device {
    device.with_key(None, 1)
}

#[sqlx::test(migrations = false)]
async fn a_sign_in_key_alone_reads_and_destroys_nothing(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let (run, reply, start) = chat.first_run("endless", "Hello");
    device.put(&format!("/v1/runs/{run}"), &start).await;
    let mut follower = device.follow(run, 0).await;
    follower.event().await.unwrap();
    let mut temporary = start.clone();
    temporary.as_object_mut().unwrap().remove("store");
    let other_run = Uuid::now_v7();
    let path = format!("/v1/runs/{other_run}");
    assert_eq!(device.put(&path, &temporary).await.status, 201);

    let new = Uuid::now_v7();
    let id = chat.id;
    let wrap = &device.vaults().await[0]["wraps"][0];
    let wrap = wrap["id"].as_str().unwrap().to_owned();
    let none = Value::Null;
    let rotation = device.with_key(Some([8; 32]), 2);
    let rotation = json!({
        "access_verifier": rotation.access_verifier(),
        "wraps": rotation.new_vault(&none)["wraps"],
        "chat_keys": { id.to_string(): BASE64.encode([2; 60]) },
    });
    let record = json!({ "revision": 2, "ciphertext": "AAAA" });
    let removal = json!({ "removal_secret": BASE64.encode(b"removal") });
    let refused = [
        ("GET", "/v1/vault".to_owned(), &none),
        ("DELETE", "/v1/vault".into(), &none),
        ("PUT", "/v1/keys/2".into(), &rotation),
        ("PUT", format!("/v1/keys/1/wraps/{new}"), &none),
        ("DELETE", format!("/v1/keys/1/wraps/{wrap}"), &removal),
        ("GET", "/v1/changes".into(), &none),
        ("PUT", format!("/v1/chats/{new}"), &none),
        ("DELETE", format!("/v1/chats/{id}"), &none),
        ("PUT", format!("/v1/chats/{id}/bin"), &none),
        ("DELETE", format!("/v1/chats/{id}/bin"), &none),
        ("POST", "/v1/chats/delete-at".into(), &none),
        ("POST", format!("/v1/chats/{id}/erase"), &none),
        ("PUT", format!("/v1/chats/{id}/records/{reply}"), &record),
        ("PUT", format!("/v1/chats/{id}/blobs/{new}"), &none),
        ("GET", format!("/v1/chats/{id}/blobs/{new}"), &none),
        ("DELETE", format!("/v1/chats/{id}/blobs/{new}"), &none),
        ("GET", "/v1/runs".into(), &none),
        ("PUT", format!("/v1/runs/{new}"), &temporary),
        ("GET", format!("/v1/runs/{run}"), &none),
        ("GET", format!("/v1/runs/{run}/events"), &none),
        ("GET", format!("/v1/runs/{other_run}/events"), &none),
        ("POST", format!("/v1/runs/{run}/cancel"), &none),
        ("GET", "/v1/gateway-reports/sha256:00".into(), &none),
        ("GET", "/v1/features".into(), &none),
        ("POST", "/v1/transcriptions".into(), &none),
    ];
    let stored = async || -> Vec<String> {
        let rows = "select t::text from vaults t union all select t::text from key_wraps t
             union all select t::text from chats t union all select t::text from runs t order by 1";
        sqlx::query_scalar(rows).fetch_all(&pool).await.unwrap()
    };
    // Leases and saved replies go on changing; what is there does not.
    let before = stored().await.len();
    let wrong = device.with_key(Some([9; 32]), 1);
    for thief in [thief_of(&device), wrong.clone()] {
        for (method, path, body) in &refused {
            let body = body.to_string();
            let answer = thief.send(method, path, body.as_bytes()).await;
            assert_eq!(answer.status, 403, "{method} {path}");
            let answer = answer.json().await;
            assert_eq!(answer["error"]["kind"], "locked", "{method} {path}");
            assert_eq!(answer.as_object().unwrap().len(), 1);
        }
        // What is left: the models, and the list of vaults.
        for path in ["/v1/vaults", "/v1/models"] {
            assert_eq!(thief.get(path).await.status, 200, "{path}");
        }
        // An existing vault is not made anew.
        let vault = format!("/v1/vaults/{}", device.vault);
        let own = wrong.new_vault(&json!([device.vault]));
        assert_eq!(thief.put(&vault, &own).await.status, 409);
    }
    // Every operation is in one of the lists (one is there twice), or it asks for a deletion, which
    // has a test of its own.
    let api = include_str!("../openapi.yaml");
    let sealed = api.matches("tags: [sealed]").count();
    assert_eq!(sealed, refused.len() - 1 + 3 + 1);
    assert_eq!(stored().await.len(), before);
    assert!(follower.event().await.is_some());
    assert_eq!(upstream.calls.lock().unwrap().abandoned, 0);
    assert_eq!(device.get("/v1/changes").await.status, 200);
}

#[sqlx::test(migrations = false)]
async fn a_recording_comes_back_as_text(pool: PgPool) {
    let (upstream, home, device) = setup(&pool).await;
    let features = device.get("/v1/features").await.json().await;
    let transcription = &features["transcription"];
    assert_eq!(transcription["model"], "speech");
    // It may hold anything, also what looks like the end of a form.
    let mut recording = b"\r\n--\r\n\0".repeat(2 << 20);
    recording.truncate(transcription["maxBytes"].as_u64().unwrap() as usize);
    let answer = device
        .transcribe("?language=de", "Audio/WebM;codecs=opus", &recording)
        .await;
    assert_eq!(answer.status, 200);
    let answer = answer.json().await;
    assert_eq!(answer["text"], "A planted sentence.");
    assert_eq!(answer["seconds"], 3);
    // The client finds the report behind the receipt.
    let keyset = answer["receipt"]["workload_keyset_digest"].as_str();
    let report = format!("/v1/gateway-reports/{}", keyset.unwrap());
    assert_eq!(device.get(&report).await.status, 200);
    let field = |name: &str, value: &str| (name.to_owned(), value.to_owned());
    let heard = common::Recording {
        fields: vec![field("model", "speech"), field("language", "de")],
        file_name: "recording.webm".into(),
        media_type: "audio/webm".into(),
        content: recording.clone().into(),
    };
    assert_eq!(
        std::mem::take(&mut upstream.calls.lock().unwrap().recordings),
        [heard]
    );

    recording.push(0);
    for (query, media_type, recording, kind) in [
        ("", "audio/webm", &recording[..], "tooLarge"),
        ("", "audio/webm", b"", "invalidRequest"),
        ("", "video/webm", b"1", "invalidRequest"),
        ("?language=de-CH", "audio/webm", b"1", "invalidRequest"),
        ("?prompt=x", "audio/webm", b"1", "invalidRequest"),
    ] {
        let refused = device.transcribe(query, media_type, recording).await;
        assert_eq!(refused.json().await["error"]["kind"], kind);
    }
    let without = |config: &mut Config| config.transcription_model = None;
    let without = Instance::start_with(&upstream, &pool, without).await;
    let elsewhere = device.at(without.address).await;
    let features = elsewhere.get("/v1/features").await.json().await;
    assert!(features.get("transcription").is_none());
    let refused = elsewhere.transcribe("", "audio/webm", b"1").await;
    assert_eq!(refused.status, 404);

    // A gateway that does not say that it obeys the demand gets no recording.
    upstream.shown.lock().unwrap().obeys_header_at.clear();
    drop(home);
    let home = Instance::start(&upstream, &pool).await;
    let device = device.at(home.address).await;
    let refused = device.transcribe("", "audio/webm", b"1").await;
    assert_eq!(refused.json().await["error"]["kind"], "verification");
    assert_eq!(device.get("/v1/models").await.status, 200);
    assert!(upstream.calls.lock().unwrap().recordings.is_empty());
}

#[sqlx::test(migrations = false)]
async fn of_two_first_vaults_one_wins_and_the_other_device_learns_it(pool: PgPool) {
    let upstream = upstream().await;
    let home = Instance::start(&upstream, &pool).await;
    let laptop = Device::new(home.address, "redpill", "sk-alice").await;
    let phone = laptop.with_other_vault([5; 32]);
    let none = json!([]);
    let make = async |device: &Device| {
        let path = format!("/v1/vaults/{}", device.vault);
        device.put(&path, &device.new_vault(&none)).await
    };
    let (a, b) = tokio::join!(make(&laptop), make(&phone));
    let (won, lost, refusal) = match (a.status, b.status) {
        (204, 409) => (laptop, phone, b),
        (409, 204) => (phone, laptop, a),
        statuses => panic!("{statuses:?}"),
    };
    assert_eq!(refusal.json().await["error"]["kind"], "conflict");
    // Again, as when the answer was lost.
    assert_eq!(make(&won).await.status, 204);
    assert_eq!(won.vaults().await.len(), 1);
    assert_eq!(won.get("/v1/changes").await.status, 200);
    assert_eq!(lost.get("/v1/changes").await.status, 403);
}

#[sqlx::test(migrations = false)]
async fn vaults_leave_each_other_alone(pool: PgPool) {
    let (_upstream, _home, owner) = setup(&pool).await;
    let chat = ChatOnDevice::new(&owner);
    let (run, reply, start) = chat.first_run("quick", "Hello");
    owner.put(&format!("/v1/runs/{run}"), &start).await;
    owner.ended(run).await;
    let fill = async |device: &Device, bytes: i64| {
        sqlx::query("update vaults set stored_bytes = $2 where id = $1")
            .bind(device.vault)
            .bind(bytes)
            .execute(&pool)
            .await
            .unwrap();
    };
    let limit = async |device: &Device| {
        let vault = device.get("/v1/vault").await.json().await;
        assert_eq!(vault["id"], device.vault.to_string());
        vault["limits"]["vault_bytes"].as_i64().unwrap()
    };
    let writes = async |device: &Device| {
        let chat = ChatOnDevice::new(device);
        device
            .put(&format!("/v1/chats/{}", chat.id), &chat.created())
            .await
            .status
    };
    let day_passes = async || {
        let earlier = "update people set vaults_made = array(select at - interval '23 hours' from unnest(vaults_made) at)";
        sqlx::query(earlier).execute(&pool).await.unwrap();
    };
    let full = limit(&owner).await;
    fill(&owner, full).await;

    // Somebody with a stolen sign-in key makes vaults, and fills them.
    let thief = |number: u8| owner.with_other_vault([number; 32]);
    let mut stolen = Vec::new();
    for number in 1..=2 {
        let vault = thief(number);
        vault.make_vault().await;
        assert_eq!(limit(&vault).await, full);
        // A full vault takes nothing from another.
        assert_eq!(writes(&vault).await, 204);
        fill(&vault, full).await;
        stolen.push(vault);
    }
    // Deleting one gives back no try.
    assert_eq!(stolen[1].send("DELETE", "/v1/vault", b"").await.status, 204);
    let refused = thief(3).try_vault().await;
    assert_eq!(refused.status, 429);
    assert_eq!(refused.json().await["error"]["kind"], "rateLimit");
    fill(&owner, 0).await;
    assert_eq!(limit(&owner).await, full);
    assert_eq!(writes(&owner).await, 204);
    assert_eq!(chat.read(&owner, reply).await["status"], "done");

    // Later ones get less, and never what others have. Every day one can be made.
    day_passes().await;
    for number in 3..=5 {
        thief(number).make_vault().await;
    }
    day_passes().await;
    let new = owner.with_other_vault([9; 32]);
    new.make_vault().await;
    assert_eq!(limit(&new).await, full / 32);
    assert_eq!(writes(&new).await, 204);
    assert_eq!(limit(&owner).await, full);
    assert_eq!(owner.vaults().await.len(), 6);
}

#[sqlx::test(migrations = false)]
async fn a_vault_is_deleted_without_its_key_only_if_nobody_uses_it(pool: PgPool) {
    let (_upstream, _home, owner) = setup(&pool).await;
    let thief = thief_of(&owner);
    let path = format!("/v1/vaults/{}/deletion", owner.vault);
    let ask = async || {
        let asked = thief.send("POST", &path, b"").await;
        assert_eq!(asked.status, 200);
        asked.json().await["deletes_on"].clone()
    };
    let day = ask().await;
    let earlier =
        "update vaults set deletion_asked_on = deletion_asked_on - 9, used_on = used_on - 9";
    sqlx::query(earlier).execute(&pool).await.unwrap();
    let sooner = ask().await;
    assert!(sooner.as_str() < day.as_str(), "{sooner} {day}");
    // To look at the vaults is no use of one.
    let listed = owner.vaults().await.remove(0);
    assert_eq!(listed["deletes_on"], sooner);
    assert!(listed["used_on"].as_str() < listed["created_on"].as_str());
    // To show its secret is.
    assert_eq!(owner.get("/v1/vault").await.status, 200);
    let listed = owner.vaults().await.remove(0);
    assert_eq!(listed.get("deletes_on"), None);
    assert_eq!(listed["used_on"], listed["created_on"]);
    // Nobody asks it for another user's vault.
    let bob = Device::new(&owner.instance, "redpill", "sk-bob").await;
    assert_eq!(bob.send("POST", &path, b"").await.status, 404);
}

/// Whoever can sign in can copy a wrap of the owner's into a vault of their own,
/// and the owner's passkey opens it. The vault is not opened by that.
#[sqlx::test(migrations = false)]
async fn a_copied_wrap_or_row_leads_the_owner_nowhere(pool: PgPool) {
    let (_upstream, _home, owner) = setup(&pool).await;
    let wraps = owner.vaults().await[0]["wraps"].clone();
    let decoy = owner.with_other_vault([9; 32]);
    let mut copied = decoy.new_vault(&json!([owner.vault]));
    copied["wraps"] = wraps.clone();
    let path = format!("/v1/vaults/{}", decoy.vault);
    assert_eq!(decoy.put(&path, &copied).await.status, 204);
    assert_eq!(owner.vaults().await[1]["wraps"], wraps);
    // The key from the wrap makes another secret for another vault.
    let mut deceived = owner.clone();
    deceived.vault = decoy.vault;
    assert_eq!(deceived.get("/v1/vault").await.status, 403);

    // Whoever controls the database lets the owner's secret lead to their vault.
    let swap = "update vaults set
       subject = case when id = $1 then 'nobody' else subject end,
       access_verifier = decode($2, 'hex')";
    sqlx::query(swap)
        .bind(owner.vault)
        .bind(owner.access_verifier())
        .execute(&pool)
        .await
        .unwrap();
    // The client sees that it is not the one it asked for.
    let vault = owner.get("/v1/vault").await.json().await;
    assert_eq!(vault["id"], decoy.vault.to_string());
    // Even if it does not look, no chat goes there: what it sealed is for its own
    // vault, and the service opens it for this one.
    let chat = ChatOnDevice::new(&owner);
    let (run, _, start) = chat.first_run("quick", "Hello");
    let refused = owner.put(&format!("/v1/runs/{run}"), &start).await;
    assert_eq!(refused.status, 400);
    assert_eq!(decoy.get("/v1/changes").await.status, 403);
}

/// The database may refuse access and never grant it: whoever can write to it
/// makes Alice's vault theirs, and reads and stops nothing that is in memory.
#[sqlx::test(migrations = false)]
async fn who_controls_the_database_reads_no_run_in_memory(pool: PgPool) {
    let (upstream, _home, alice) = setup(&pool).await;
    let chat = ChatOnDevice::new(&alice);
    let (done, reply, start) = chat.first_run("quick", "Hello");
    assert_eq!(
        alice.put(&format!("/v1/runs/{done}"), &start).await.status,
        201
    );
    alice.ended(done).await;
    let current = chat.stored(&alice, reply).await;
    let (stored, _, start) = ChatOnDevice::new(&alice).first_run("endless", "Hello");
    let mut temporary = start.clone();
    temporary.as_object_mut().unwrap().remove("store");
    let temporary_run = Uuid::now_v7();
    for (run, start) in [(stored, start), (temporary_run, temporary)] {
        let started = alice.put(&format!("/v1/runs/{run}"), &start).await;
        assert_eq!(started.status, 201);
    }
    let runs = [done, stored, temporary_run];
    let give = async |subject: &str, verifier: &str| {
        let rewrite =
            "update vaults set subject = $2, access_verifier = decode($3, 'hex') where id = $1";
        sqlx::query(rewrite)
            .bind(alice.vault)
            .bind(subject)
            .bind(verifier)
            .execute(&pool)
            .await
            .unwrap();
    };
    let own = alice.access_verifier();
    let shown = async |device: &Device| {
        for run in runs {
            let answer = device.follow(run, 0).await;
            assert_eq!(answer.status, 404);
            assert_eq!(answer.json().await["error"]["kind"], "notFound");
            let path = format!("/v1/runs/{run}/cancel");
            assert_eq!(device.send("POST", &path, b"").await.status, 404);
        }
    };

    // Somebody else's sign-in, with a key of their own.
    give("mallory", &own).await;
    let mallory = Device::new(&alice.instance, "redpill", "sk-mallory").await;
    assert_eq!(mallory.vault, alice.vault);
    // Even with Alice's account key: the sign-in is not hers.
    let informed = mallory.with_key(Some(Sha256::digest("sk-alice").into()), 1);
    assert_eq!(informed.access_verifier(), own);
    shown(&informed).await;
    let mallory = mallory.with_key(Some([9; 32]), 1);
    give("mallory", &mallory.access_verifier()).await;
    assert_eq!(mallory.get("/v1/changes").await.status, 200);
    shown(&mallory).await;
    // Continuing Alice's reply needs her chat key.
    let continues = |chat: &ChatOnDevice| {
        let (run, _, mut start) = chat.first_run("quick", "Hello");
        let store = start["store"].as_object_mut().unwrap();
        store.remove("new_chat");
        store.insert("records".into(), json!([]));
        store["reply"]["record_id"] = reply.to_string().into();
        store["reply"]["append"] = true.into();
        store["reply"]["base_revision"] = current["revision"].clone();
        (format!("/v1/runs/{run}"), start)
    };
    let mut forged = ChatOnDevice::new(&mallory);
    forged.id = chat.id;
    let (path, start) = continues(&forged);
    assert_eq!(mallory.put(&path, &start).await.status, 400);

    // Alice's own sign-in key, stolen, with another account key.
    let thief = alice.with_key(Some([9; 32]), 1);
    give("alice", &thief.access_verifier()).await;
    assert_eq!(thief.get("/v1/changes").await.status, 200);
    shown(&thief).await;

    // Her runs went on, and are hers.
    assert_eq!(upstream.calls.lock().unwrap().abandoned, 0);
    give("alice", &own).await;
    for run in runs {
        let first = alice.follow(run, 0).await.event().await.unwrap();
        assert_ne!(first["event"]["type"], "end");
    }
    let (path, start) = continues(&chat);
    assert_eq!(alice.put(&path, &start).await.status, 201);
}

/// Starts an instance in this test's own runtime.
async fn serve_here(upstream: &Upstream, pool: &PgPool) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let config = config(listener.local_addr().unwrap(), upstream, quick_timing());
    serve(listener, config, database(pool)).await
}

#[sqlx::test(migrations = false)]
async fn an_instance_proves_the_key_it_opens_requests_with(pool: PgPool) {
    let upstream = upstream().await;
    let address = serve_here(&upstream, &pool).await;
    let http = reqwest::Client::new();
    let ask = async |nonce: &str| {
        let url = format!("http://{address}/v1/aci/attestation?nonce={nonce}");
        http.get(url).send().await.unwrap()
    };
    let nonce = "ab".repeat(32);
    // Clients ask inside the seal, and others from outside.
    let stranger = Device::stranger(address, "redpill", "sk-nobody").await;
    let sealed = stranger
        .get(&format!("/v1/aci/attestation?nonce={nonce}"))
        .await;
    assert_eq!(sealed.status, 200);
    let sealed: AttestationReport = serde_json::from_value(sealed.json().await).unwrap();
    let report: AttestationReport = ask(&nonce).await.json().await.unwrap();
    assert_eq!(sealed.workload_keyset_digest, report.workload_keyset_digest);
    let check = async |nonce: &str, program: &str| {
        let accepted = [hex::encode(Sha256::digest(program))];
        let appraisal = appraise_report(AppraisalInputs {
            report: &report,
            nonce: Some(nonce),
            now_secs: SystemTime::UNIX_EPOCH.elapsed().unwrap().as_secs(),
            expiry_waived: false,
            quote: QuoteSource::Offline { reason: "test" },
            accepted_composes: &accepted,
            accepted_releases: None,
            custody: CustodyEvidence::NotConfigured { reason: "test" },
            channel: ChannelEvidence::Unobservable { reason: "test" },
            explain: false,
        });
        let appraisal = appraisal.await.unwrap();
        let passed = |id| appraisal.results.iter().any(|r| r.id == id && r.passed());
        let all = [CheckId::Binding, CheckId::Expiry, CheckId::Provenance];
        (all.map(passed), appraisal.identity)
    };
    let (passed, identity) = check(&nonce, "chat").await;
    assert_eq!(passed, [true; 3]);
    let proven = &identity.unwrap().keyset.e2ee_public_keys;
    let keys = http.get(format!("http://{address}/.well-known/ohttp-gateway"));
    let keys = keys.send().await.unwrap().bytes().await.unwrap();
    assert_eq!(proven.len(), 1);
    assert_eq!(proven[0].public_key_hex, hex::encode(&keys[2..]));
    // Neither another question nor another program.
    assert!(!check(&"cd".repeat(32), "chat").await.0[0]);
    assert!(!check(&nonce, "other").await.0[2]);
    assert_eq!(ask("short").await.status(), 400);
    let instances = http.get(format!("http://{address}/v1/instances"));
    let instances: Value = instances.send().await.unwrap().json().await.unwrap();
    assert_eq!(instances["instances"][0]["accepting"], true);
}

#[sqlx::test(migrations = false)]
async fn a_machine_that_cannot_prove_itself_serves_nobody(pool: PgPool) {
    let upstream = upstream().await;
    let mut config = config(upstream.address, &upstream, quick_timing());
    config.guest = "/nowhere.sock".into();
    let refused = chat_service::start(config, database(&pool)).await;
    assert!(matches!(refused, Err(StartError::Guest(_))));
}

/// What a new instance with these releases answers when asked for its models.
async fn models_with(upstream: &Upstream, pool: &PgPool, releases: ReleaseSource) -> u16 {
    let instance = Instance::start_with(upstream, pool, |config| config.releases = releases).await;
    let device = Device::new(instance.address, "redpill", "sk-alice").await;
    device.get("/v1/models").await.status
}

#[sqlx::test(migrations = false)]
async fn a_gateway_that_no_release_lists_is_not_used(pool: PgPool) {
    let upstream = upstream().await;
    let mut elsewhere: Value = serde_json::from_slice(&measurements(0)).unwrap();
    let key = elsewhere["tls"]["127.0.0.1"].take();
    elsewhere["tls"] = json!({ "gateway.example.com": key });
    let elsewhere = GatewayRelease::parse(elsewhere.to_string().as_bytes()).unwrap();
    let elsewhere = ReleaseSource::Fixed(vec![elsewhere]);
    assert_eq!(models_with(&upstream, &pool, elsewhere).await, 502);
    assert_eq!(upstream.calls.lock().unwrap().heard, 0);
}

#[sqlx::test(migrations = false)]
async fn only_releases_on_a_list_that_holds_are_accepted(pool: PgPool) {
    let upstream = upstream().await;
    let host = Host::new().await;
    let release = measurements(0);
    let listed = [("gateway-stable.json", &release[..])];
    let models =
        async || models_with(&upstream, &pool, ReleaseSource::List(host.list.clone())).await;
    // No list at all, one that is out of date, and one by a single holder.
    assert_eq!(models().await, 502);
    let editions = [("timestamp", &[1, 2][..]), ("", &[1])];
    for (expired, by) in editions {
        host.publish(Edition {
            entries: &listed,
            expired,
            by,
            ..Edition::default()
        });
        assert_eq!(models().await, 502);
    }
    assert_eq!(upstream.calls.lock().unwrap().heard, 0);
    host.publish(Edition {
        version: 2,
        entries: &listed,
        ..Edition::default()
    });
    assert_eq!(models().await, 200);
    // The host is down when an instance starts: the saved list bridges that.
    let files = std::mem::take(&mut *host.files.lock().unwrap());
    assert_eq!(models().await, 200);
    *host.files.lock().unwrap() = files;
    // Withdrawn.
    host.publish(Edition {
        version: 3,
        entries: &[],
        ..Edition::default()
    });
    assert_eq!(models().await, 502);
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
            "issuers": [{
                "kind": "redpill",
                "identity": "https://127.0.0.1:1/account",
                "gateway": "https://127.0.0.1:1/v1",
            }],
            "origins": ["https://chat.example.com"],
            "gateway_releases": { "named": [Machine::running("gateway").measurements(&"ab".repeat(32))] },
            "test_machine": true,
        })
    };
    let url = database_url(&pool).await;
    let file = std::env::temp_dir().join(format!("{}.json", Uuid::new_v4()));
    let start = |settings: Value| {
        std::fs::write(&file, settings.to_string()).unwrap();
        tokio::process::Command::new(env!("CARGO_BIN_EXE_phala-chat-service"))
            .arg(&file)
            .env_clear()
            .env("DATABASE_URL", &url)
            .stderr(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .unwrap()
    };
    let mut unknown = settings("/nowhere.sock");
    unknown["unknown"] = true.into();
    for wrong in [settings("/nowhere.sock"), unknown] {
        let ended = start(wrong).wait_with_output().await.unwrap();
        assert_eq!(ended.status.code(), Some(1));
        assert!(!ended.stderr.is_empty());
    }
    // Only a test machine may use a database that does not prove itself.
    let mut real = settings(&Machine::running("chat").guest());
    real["test_machine"] = false.into();
    real["gateway_releases"] =
        json!({ "list": { "url": "https://127.0.0.1:1", "root": {}, "state": "/nowhere" } });
    let ended = tokio::time::timeout(Duration::from_secs(10), start(real).wait_with_output());
    let ended = ended.await.expect("it stops").unwrap();
    assert_eq!(ended.status.code(), Some(1));
    let said = String::from_utf8(ended.stderr).unwrap();
    assert!(said.contains("the database could not be reached"), "{said}");
    let _running = start(settings(&Machine::running("chat").guest()));
    let report = format!(
        "http://{address}/v1/aci/attestation?nonce={}",
        "ab".repeat(32)
    );
    let mut status = None;
    for _ in 0..100 {
        if let Ok(answer) = reqwest::get(&report).await {
            status = Some(answer.status());
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(status, Some(reqwest::StatusCode::OK));
    std::fs::remove_file(&file).unwrap();
}

#[sqlx::test(migrations = false)]
async fn nothing_is_sent_to_a_gateway_that_does_not_prove_itself(pool: PgPool) {
    let logged = logged();
    let upstream = upstream().await;
    let good = || Shown::new(Machine::running("gateway"));
    let cases = [
        ("another program", Shown::new(Machine::running("other"))),
        (
            "a TLS key of no release",
            Shown {
                key: 2,
                names: 2,
                ..good()
            },
        ),
        ("somebody else with its report", Shown { key: 2, ..good() }),
        (
            "an old report",
            Shown {
                nonce: Some("ab".repeat(32)),
                ..good()
            },
        ),
        (
            "an expired one",
            Shown {
                not_after: 1,
                ..good()
            },
        ),
        (
            "another OS",
            Shown::new(Machine::running("gateway").with_other_boot()),
        ),
        (
            "an edited log",
            Shown::new(Machine::running("gateway").with_edited_log()),
        ),
        (
            "a list of models that it has not confirmed since it started",
            Shown {
                list_verified_at: None,
                ..good()
            },
        ),
        (
            "one that it confirmed long ago",
            Shown {
                list_verified_at: Some(now() - 25 * 60 * 60),
                ..good()
            },
        ),
    ];
    for (case, shown) in cases {
        *upstream.shown.lock().unwrap() = shown;
        let instance = Instance::start(&upstream, &pool).await;
        let device = Device::new(instance.address, "redpill", "sk-alice").await;
        // The cases share a vault, which only the first one makes.
        device.try_vault().await;
        let models = device.get("/v1/models").await;
        assert_eq!(models.status, 502, "{case}");
        assert_eq!(models.json().await["error"]["kind"], "verification");
        let start =
            json!({ "model": "quick", "messages": [{ "role": "user", "content": "Hello" }] });
        let run = Uuid::now_v7();
        device.put(&format!("/v1/runs/{run}"), &start).await;
        let ended = device.ended(run).await;
        assert_eq!(ended["error"], "verification", "{case}");
        assert_eq!(upstream.calls.lock().unwrap().heard, 0, "{case}");
    }
    // The old report is refused for its nonce, and not only for what follows.
    let logs = String::from_utf8(logged.0.lock().unwrap().clone()).unwrap();
    assert!(logs.contains("Binding: "));
}

#[sqlx::test(migrations = false)]
async fn only_a_model_that_the_gateway_holds_to_its_list_gets_a_prompt(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let models = device.get("/v1/models").await.json().await;
    let entry = |id: &str| json!({ "id": id, "context_length": 1000 });
    assert_eq!(models["data"], json!([entry("Quick"), entry("slow")]));
    for model in ["unlisted", "optional"] {
        let (run, status, _) = start(&device, model).await;
        assert_eq!(status, 201);
        assert_eq!(device.ended(run).await["error"], "modelUnavailable");
    }
    assert!(upstream.calls.lock().unwrap().replies.is_empty());
}

#[sqlx::test(migrations = false)]
async fn a_receipt_that_names_another_model_proves_nothing(pool: PgPool) {
    let (_, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let (run, reply, start) = chat.first_run("strayed", "Hello");
    device.put(&format!("/v1/runs/{run}"), &start).await;
    assert_eq!(device.ended(run).await["state"], "done");
    let stored = chat.read(&device, reply).await;
    assert_eq!(text_of(&stored), words(5));
    assert!(stored["responses"][0].get("receipt").is_none());
}

#[sqlx::test(migrations = false)]
async fn a_quote_that_no_hardware_signed_is_refused(pool: PgPool) {
    let upstream = upstream().await;
    let vendor = |config: &mut Config| config.quotes = QuoteCheck::Vendor;
    let instance = Instance::start_with(&upstream, &pool, vendor).await;
    let device = Device::new(instance.address, "redpill", "sk-alice").await;
    let models = device.get("/v1/models").await;
    assert_eq!(models.json().await["error"]["kind"], "verification");
    assert_eq!(upstream.calls.lock().unwrap().heard, 0);
}

#[sqlx::test(migrations = false)]
async fn a_gateway_with_a_new_key_proves_itself_again(pool: PgPool) {
    let upstream = upstream().await;
    let address = serve_here(&upstream, &pool).await;
    let device = Device::new(address, "redpill", "sk-alice").await;
    assert_eq!(device.get("/v1/models").await.status, 200);
    *upstream.shown.lock().unwrap() = Shown {
        key: 1,
        names: 1,
        ..Shown::new(Machine::running("gateway"))
    };
    assert_eq!(device.get("/v1/models").await.status, 200);
    // Somebody in between has another key, and can only pass its reports on.
    upstream.shown.lock().unwrap().key = 2;
    assert_eq!(device.get("/v1/models").await.status, 502);
    assert_eq!(upstream.calls.lock().unwrap().heard, 2);
}

#[sqlx::test(migrations = false)]
async fn the_report_behind_a_receipt_can_be_read(pool: PgPool) {
    let (_upstream, _home, device) = setup(&pool).await;
    let (run, _, start) = ChatOnDevice::new(&device).first_run("quick", "Hello");
    device.put(&format!("/v1/runs/{run}"), &start).await;
    let events = device.follow(run, 0).await.events().await;
    let receipt = events.iter().find(|e| e["event"]["type"] == "receipt");
    let digest = receipt.unwrap()["event"]["receipt"]["workload_keyset_digest"].clone();
    let path = format!("/v1/gateway-reports/{}", digest.as_str().unwrap());
    let kept = device.get(&path).await.json().await;
    assert_eq!(kept["report"]["workload_keyset_digest"], digest);
    assert_eq!(kept["nonce"].as_str().unwrap().len(), 64);
    let unknown = device.get("/v1/gateway-reports/sha256:00").await;
    assert_eq!(unknown.status, 404);
}

#[sqlx::test(migrations = false)]
async fn a_sealed_request_is_served_once_and_nothing_is_served_unsealed(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let now = SystemTime::now();
    let (sealed, request) = device.seal("GET", "/v1/vaults", b"", now).await;
    let first = Device::open(device.post(sealed.clone()).await, &request).await;
    assert_eq!(first.status, 200);
    let again = Device::open(device.post(sealed.clone()).await, &request).await;
    assert_eq!(again.status, 409);

    let old = now - Duration::from_secs(400);
    let (late, request) = device.seal("GET", "/v1/vaults", b"", old).await;
    assert_eq!(
        Device::open(device.post(late).await, &request).await.status,
        400
    );

    // Another instance has another key.
    let elsewhere = Instance::start(&upstream, &pool).await;
    let other = device.at(elsewhere.address).await;
    let refused = other.post(sealed).await;
    assert_eq!(refused.status(), 400);
    assert!(refused.text().await.unwrap().contains("#ohttp-key"));

    // A head that would take many times its size to read.
    for (fields, status) in [(90, 200), (1000, 400)] {
        let mut message = bhttp::Message::request(
            b"GET".to_vec(),
            b"https".to_vec(),
            device.instance.split_once("://").unwrap().1.into(),
            format!("/v1/aci/attestation?nonce={}", "ab".repeat(32)).into(),
        );
        message.put_header("date", httpdate::fmt_http_date(SystemTime::now()));
        for _ in 0..fields {
            message.put_header("x", "");
        }
        let (sealed, request) = device.seal_message(&message).await;
        let answer = Device::open(device.post(sealed).await, &request).await;
        assert_eq!(answer.status, status);
    }

    let plain = reqwest::Client::builder().no_proxy().build().unwrap();
    let unsealed = plain
        .get(format!("{}/v1/vaults", device.instance))
        .bearer_auth("sk-alice")
        .header("x-issuer", "redpill");
    assert_eq!(unsealed.send().await.unwrap().status(), 404);
}

#[sqlx::test(migrations = false)]
async fn a_browser_may_send_sealed_requests_from_our_pages_only(pool: PgPool) {
    let ours = "https://chat.example.com";
    let upstream = upstream().await;
    let instance = Instance::start_with(&upstream, &pool, |config| {
        config.origins = vec![ours.parse().unwrap()];
    })
    .await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    for (origin, allowed) in [(ours, true), ("https://example.org", false)] {
        let answer = client
            .request(
                reqwest::Method::OPTIONS,
                format!("http://{}{OHTTP_GATEWAY_PATH}", instance.address),
            )
            .header("origin", origin)
            .header("access-control-request-method", "POST")
            .header("access-control-request-headers", "content-type,incremental")
            .send()
            .await
            .unwrap();
        let headers = answer.headers();
        assert_eq!(headers.contains_key("access-control-allow-origin"), allowed);
        let sent = headers["access-control-allow-headers"].to_str().unwrap();
        assert_eq!(sent, "content-type,incremental");
    }
}

#[derive(Clone, Default)]
struct Lines(Arc<Mutex<Vec<u8>>>);

impl Write for Lines {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Everything any part of the process logs, at the finest level.
fn logged() -> Lines {
    static LINES: OnceLock<Lines> = OnceLock::new();
    LINES
        .get_or_init(|| {
            let lines = Lines::default();
            let writer = lines.clone();
            tracing_subscriber::fmt()
                .with_max_level(tracing::Level::TRACE)
                .with_writer(move || writer.clone())
                .init();
            lines
        })
        .clone()
}

#[sqlx::test(migrations = false)]
async fn no_content_reaches_the_logs_or_the_database(pool: PgPool) {
    let logged = logged();
    let (_, _home, device) = setup(&pool).await;
    let device = Device::new(&device.instance, "redpill", "sk-planted-credential").await;
    device.make_vault().await;
    let chat = ChatOnDevice::new(&device);
    let (run, _, start) = chat.first_run("quick", "a planted question");
    device.put(&format!("/v1/runs/{run}"), &start).await;
    device.ended(run).await;
    // A temporary chat, and requests that fail.
    let temporary = Uuid::now_v7();
    let mut secret = start.clone();
    secret.as_object_mut().unwrap().remove("store");
    assert_eq!(
        device
            .put(&format!("/v1/runs/{temporary}"), &secret)
            .await
            .status,
        201
    );
    let events = device.follow(temporary, 0).await.events().await;
    assert!(events.last().unwrap()["event"].get("revision").is_none());
    let bad = json!({ "model": 1, "messages": "a planted question" });
    let refused = device
        .put(&format!("/v1/runs/{}", Uuid::now_v7()), &bad)
        .await;
    assert!(!refused.json().await.to_string().contains("planted"));

    let mut stored = String::new();
    for table in ["vaults", "key_wraps", "chats", "records", "blobs", "runs"] {
        let rows: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "select t::text from {table} t"
        )))
        .fetch_all(&pool)
        .await
        .unwrap();
        stored += &rows.join("\n");
    }
    assert!(stored.contains(&run.to_string()), "the rows were read");
    let logs = String::from_utf8(logged.0.lock().unwrap().clone()).unwrap();
    assert!(logs.contains("/v1/runs/{run}/events"), "the log was read");
    let secrets = [
        b"planted question".as_slice(),
        b"planted title",
        b"word1 word2",
        b"sk-planted-credential",
        &chat.key,
        &device.access_secret().unwrap(),
    ];
    for secret in secrets {
        for form in [
            String::from_utf8_lossy(secret).into_owned(),
            hex::encode(secret),
            BASE64.encode(secret),
        ] {
            assert!(!stored.contains(&form), "stored: {form}");
            assert!(!logs.contains(&form), "logged: {form}");
        }
    }
}
