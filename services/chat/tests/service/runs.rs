//! Runs: they go on without their client, are followed, stopped and continued, and
//! are over when their instance is.

use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use crate::*;

#[sqlx::test(migrations = false)]
async fn the_client_leaves_and_the_reply_is_there_on_return(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let (run, reply, start) = chat.first_run("slow", "Hello");
    {
        let laptop = device.clone();
        assert_eq!(laptop.put_run(run, &start).await.status, 201);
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
    holder.put_run(run, &start).await;
    for answer in [other.follow(run, 0).await, other.cancel(run).await] {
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
    device.put_run(run, &start).await;
    let mut events = device.follow(run, 0).await;
    while events.event().await.unwrap()["cursor"].as_i64().unwrap() < 5 {}
    let cancelled = device.cancel(run).await;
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
    let cancelled = device.cancel(run).await;
    assert_eq!(cancelled.json().await["state"], "stopped");
    let started = device.put_run(run, &start).await;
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
    assert_eq!(there.put_run(run, &start).await.status, 201);
    let mut events = there.follow(run, 0).await;
    while events.event().await.unwrap()["cursor"].as_i64().unwrap() < 30 {}
    until_saved(&device, &chat, reply, "word10").await;
    drop(doomed);

    assert_eq!(device.ended(run).await["state"], "interrupted");
    let end = device.follow(run, 30).await.events().await;
    assert_eq!(end[0]["event"]["state"], "interrupted");
    // The text up to the last save is there, and nothing was sent again.
    assert!(text_of(&chat.read(&device, reply).await).starts_with(&words(10)));
    assert_eq!(replies(&upstream), 1);
    // The chat takes the next message.
    let mut again = start;
    again["store"]["new_chat"] = Value::Null;
    again["store"]["records"] = json!([]);
    again["store"]["reply"]["record_id"] = json!(Uuid::now_v7());
    again["model"] = "quick".into();
    let next = device.put_run(Uuid::now_v7(), &again).await;
    assert_eq!(next.status, 201);
}

#[sqlx::test(migrations = false)]
async fn a_lost_stream_goes_on_after_its_cursor(pool: PgPool) {
    let (_, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let (run, reply, start) = chat.first_run("slow", "Hello");
    device.put_run(run, &start).await;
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
    device.put_run(run, &start).await;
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

    let store = &mut start["store"];
    store["new_chat"] = Value::Null;
    store["records"] = json!([]);
    store["reply"]["append"] = true.into();
    store["reply"]["base_revision"] = (revision - 1).into();
    let second = Uuid::now_v7();
    let stale = device.put_run(second, &start).await;
    assert_eq!(stale.status, 409);
    assert_eq!(stale.json().await["current"]["revision"], revision);

    start["store"]["reply"]["base_revision"] = revision.into();
    assert_eq!(device.put_run(second, &start).await.status, 201);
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
    device.put_run(run, &start).await;
    let write = json!({ "revision": 2, "ciphertext": chat.seal(reply, 2, &json!({})) });
    let path = format!("/v1/chats/{}/records/{reply}", chat.id);
    assert_eq!(
        device.put(&path, &write).await.json().await["error"]["kind"],
        "busy"
    );
    // A second run in the same chat has to wait too.
    let (other, _, mut start) = chat.first_run("quick", "Hello");
    start["store"]["new_chat"] = Value::Null;
    let refused = device.put_run(other, &start).await;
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
        device.put_run(run, &start).await;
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
        device.put_run(run, &start).await;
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
async fn a_model_thinks_as_long_as_the_user_chose(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let features = device.get("/v1/features").await.json().await;
    assert_eq!(features["reasoning"], json!({}));
    let start = |model: &str, reasoning: Value| {
        json!({ "model": model, "search": true, "reasoning": reasoning,
            "messages": [{ "role": "user", "content": "tides" }] })
    };

    // Every call of a run that searches has it, and a call without a choice has none.
    let cases = [
        ("curious", json!({ "effort": "high" }), 4),
        ("curious", json!({ "effort": "none" }), 4),
        ("strayed", json!({ "effort": "high" }), 1),
        ("untitled", json!({ "enabled": true }), 1),
        ("untitled", json!({ "enabled": false }), 1),
        ("slow", Value::Null, 1),
    ];
    for (model, reasoning, calls) in cases {
        let run = Uuid::now_v7();
        let started = device.put_run(run, &start(model, reasoning.clone())).await;
        assert_eq!(started.status, 201, "{model} {reasoning}");
        assert_eq!(device.ended(run).await["state"], "done");
        let replies = std::mem::take(&mut upstream.calls.lock().unwrap().replies);
        let sent: Vec<_> = replies
            .iter()
            .map(|call| call["reasoning"].clone())
            .collect();
        assert_eq!(sent, vec![reasoning; calls]);
        assert!(
            replies
                .iter()
                .all(|call| call.get("reasoning") != Some(&Value::Null))
        );
    }

    // What the model does not offer starts nothing.
    let cases = [
        (
            "curious",
            json!({ "effort": "low" }),
            "reasoningUnsupported",
        ),
        (
            "curious",
            json!({ "enabled": false }),
            "reasoningUnsupported",
        ),
        (
            "strayed",
            json!({ "effort": "none" }),
            "reasoningUnsupported",
        ),
        (
            "untitled",
            json!({ "effort": "high" }),
            "reasoningUnsupported",
        ),
        ("noisy", json!({ "enabled": false }), "reasoningUnsupported"),
        ("broken", json!({ "enabled": true }), "reasoningUnsupported"),
        ("quick", json!({ "enabled": true }), "reasoningUnsupported"),
        ("unlisted", json!({ "enabled": true }), "modelUnavailable"),
        (
            "curious",
            json!({ "effort": "high", "enabled": true }),
            "invalidRequest",
        ),
        ("curious", json!({ "max_tokens": 9 }), "invalidRequest"),
        ("curious", json!({}), "invalidRequest"),
    ];
    for (model, reasoning, kind) in cases {
        let run = Uuid::now_v7();
        let refused = device.put_run(run, &start(model, reasoning.clone())).await;
        assert_eq!(refused.status, 400);
        let refused = refused.json().await;
        assert_eq!(refused["error"]["kind"], kind, "{model} {reasoning}");
        assert_eq!(device.get(&format!("/v1/runs/{run}")).await.status, 404);
    }
    assert!(upstream.calls.lock().unwrap().replies.is_empty());
}

#[sqlx::test(migrations = false)]
async fn a_run_whose_lease_ran_out_writes_nothing_more(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let (run, reply, start) = chat.first_run("endless", "Hello");
    device.put_run(run, &start).await;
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
    // Well within the time that a request waits for a vault.
    let lease = Duration::from_secs(2);
    let short = move |config: &mut Config| config.timing.lease = lease;
    let instance = Instance::start_with(&upstream, &pool, short).await;
    let device = device.at(instance.address).await;
    let (run, _, start) = ChatOnDevice::new(&device).first_run("quick", "Hello");
    let mut busy = pool.begin().await.unwrap();
    sqlx::query("select from vaults for update")
        .execute(&mut *busy)
        .await
        .unwrap();
    let path = format!("/v1/runs/{run}");
    let release = async {
        tokio::time::sleep(lease + Duration::from_millis(500)).await;
        busy.commit().await.unwrap();
    };
    let (started, ()) = tokio::join!(device.put(&path, &start), release);
    assert_eq!(started.status, 201);
    assert_eq!(device.ended(run).await["state"], "done");
    assert_eq!(replies(&upstream), 1);
}

#[sqlx::test(migrations = false)]
async fn a_start_that_waited_until_the_instance_drains_is_refused(pool: PgPool) {
    let (upstream, home, device) = setup(&pool).await;
    let (run, _, start) = ChatOnDevice::new(&device).first_run("quick", "Hello");
    let mut busy = pool.begin().await.unwrap();
    sqlx::query("select from vaults for update")
        .execute(&mut *busy)
        .await
        .unwrap();
    let path = format!("/v1/runs/{run}");
    let drain = async {
        tokio::time::sleep(Duration::from_millis(300)).await;
        sqlx::query("insert into draining (instance) values ($1)")
            .bind(format!("http://{}", home.address))
            .execute(&pool)
            .await
            .unwrap();
        let empty = "select count(*) from draining where unfinished = 0";
        while sqlx::query_scalar::<_, i64>(empty)
            .fetch_one(&pool)
            .await
            .unwrap()
            == 0
        {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        busy.commit().await.unwrap();
    };
    let (refused, ()) = tokio::join!(device.put(&path, &start), drain);
    assert_eq!(refused.status, 503);
    assert_eq!(replies(&upstream), 0);
}

/// Stands before the database. It loses the answers to as many commits as the
/// counter says.
async fn forgetful_database(pool: &PgPool) -> (u16, Arc<AtomicUsize>) {
    let options = database(pool);
    let server = (options.get_host().to_owned(), options.get_port());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let losses = Arc::new(AtomicUsize::new(0));
    let left = losses.clone();
    tokio::spawn(async move {
        while let Ok((mut client, _)) = listener.accept().await {
            let mut server = TcpStream::connect(&server).await.unwrap();
            let left = left.clone();
            tokio::spawn(async move {
                let (mut asked, mut answer) = (vec![0; 1 << 16], vec![0; 1 << 16]);
                loop {
                    tokio::select! {
                        read = client.read(&mut asked) => {
                            let Ok(length @ 1..) = read else { return };
                            let asked = &asked[..length];
                            server.write_all(asked).await.unwrap();
                            let less = |left: usize| left.checked_sub(1);
                            if asked.ends_with(b"COMMIT\0")
                                && left.fetch_update(SeqCst, SeqCst, less).is_ok()
                            {
                                assert_ne!(server.read(&mut answer).await.unwrap(), 0);
                                return;
                            }
                        }
                        read = server.read(&mut answer) => {
                            let Ok(length @ 1..) = read else { return };
                            if client.write_all(&answer[..length]).await.is_err() {
                                return;
                            }
                        }
                    }
                }
            });
        }
    });
    (port, losses)
}

#[sqlx::test(migrations = false)]
async fn a_commit_whose_answer_is_lost_costs_no_text(pool: PgPool) {
    let upstream = upstream().await;
    let (port, losses) = forgetful_database(&pool).await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let config = config(listener.local_addr().unwrap(), &upstream, quick_timing());
    let behind = database(&pool).host("127.0.0.1").port(port);
    let address = serve(listener, config, behind).await;
    let device = Device::new(address, "redpill", "sk-alice").await;
    device.make_vault().await;
    let chat = ChatOnDevice::new(&device);
    let (run, reply, start) = chat.first_run("slow", "Hello");
    assert_eq!(device.put_run(run, &start).await.status, 201);

    // One while the text arrives, and those of the end.
    losses.store(1, SeqCst);
    until("a save is lost", || losses.load(SeqCst) == 0).await;
    let mut events = device.follow(run, 0).await;
    // The last word may be read after the end, as events come every 100 ms.
    while !events.event().await.unwrap().to_string().contains("word96") {}
    losses.store(2, SeqCst);
    let last = events.events().await.pop().unwrap();
    assert!(losses.load(SeqCst) < 2);
    assert_eq!(last["event"]["state"], "done");
    let stored = chat.stored(&device, reply).await;
    assert_eq!(last["event"]["revision"], stored["revision"]);
    assert_eq!(text_of(&chat.read(&device, reply).await), words(100));
    assert_eq!(device.ended(run).await["state"], "done");
}

#[sqlx::test(migrations = false)]
async fn a_title_without_a_receipt_is_not_used(pool: PgPool) {
    let (_upstream, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let (run, reply, start) = chat.first_run("untitled", "Hello");
    device.put_run(run, &start).await;
    assert_eq!(device.ended(run).await["state"], "done");
    let stored = chat.read(&device, reply).await;
    assert_eq!(text_of(&stored), words(5));
    assert_eq!(stored["title"], Value::Null);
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
    device.put_run(run, &start).await;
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
    let store = &mut start["store"];
    store["new_chat"] = Value::Null;
    store["records"] = json!([]);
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
async fn only_the_turns_of_a_chat_share_a_cache_key(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let (chat, other) = (ChatOnDevice::new(&device), ChatOnDevice::new(&device));
    let mut last = Value::Null;
    for chat in [&chat, &chat, &other] {
        let (run, _, start) = chat.first_run("quick", "Hello");
        assert_eq!(device.put_run(run, &start).await.status, 201);
        device.ended(run).await;
        last = start;
    }
    // A chat that is not stored has no key to derive one from.
    last["store"] = Value::Null;
    for _ in 0..2 {
        let run = Uuid::now_v7();
        assert_eq!(device.put_run(run, &last).await.status, 201);
        device.ended(run).await;
    }
    let calls = upstream.calls.lock().unwrap();
    let keys = calls.replies.iter();
    let keys: Vec<_> = keys.map(|call| &call["prompt_cache_key"]).collect();
    assert_eq!(keys[0], keys[1]);
    let different: std::collections::HashSet<_> = keys.iter().collect();
    assert_eq!((keys.len(), different.len()), (5, 4));
}
