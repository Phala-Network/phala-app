//! Real sealed requests, a scripted model and a desktop that can disappear mid-step.
use crate::*;

fn enable(config: &mut Config) {
    config.folder = vec![chat_service::FolderBatch::Read];
}

fn start(chat: &ChatOnDevice) -> (Uuid, Uuid, Value) {
    scripted(chat, json!(["say", "Two."]))
}

fn scripted(chat: &ChatOnDevice, next: Value) -> (Uuid, Uuid, Value) {
    let script = json!([["folder_read", {"folder":0,"path":"note.txt"}],next]);
    let (run, reply, mut body) = chat.first_run("worker", &script.to_string());
    body["title"] = false.into();
    body["search"] = true.into();
    body["folder"] = json!({"names":["Notes"],"batches":["folder-read"],"token":"a".repeat(64)});
    (run, reply, body)
}

async fn fetch(device: &Device, run: Uuid) -> Answer {
    device
        .post_json(
            &format!("/v1/runs/{run}/folder"),
            &json!({"token":"a".repeat(64)}),
        )
        .await
}

async fn pending(device: &Device) -> (ChatOnDevice, Uuid, Uuid, Value) {
    let chat = ChatOnDevice::new(device);
    let (run, reply, body) = start(&chat);
    let step = announced(device, &chat, run, reply, body).await;
    (chat, run, reply, step)
}

async fn announced(
    device: &Device,
    chat: &ChatOnDevice,
    run: Uuid,
    reply: Uuid,
    body: Value,
) -> Value {
    assert_eq!(device.put_run(run, &body).await.status, 201);
    // Close the stream after the hint and recover solely through the endpoint.
    let mut stream = device.follow(run, 0).await;
    loop {
        let event = stream.event().await.unwrap();
        let kind = &event["event"]["type"];
        if kind == "tool" || (kind == "snapshot" && event["event"]["parts"][1]["type"] == "tool") {
            break;
        }
    }
    drop(stream);
    let stored = chat.read(device, reply).await;
    let step = fetch(device, run).await.json().await["pending"].take();
    assert_eq!(step["name"], "folder_read");
    assert_eq!(step["input"]["path"], "note.txt");
    assert_eq!(step["step"], stored["parts"][1]["callId"]);
    assert_eq!(stored["parts"][1]["state"], "input-available");
    assert!(!stored.to_string().contains(&"a".repeat(64)));
    step["step"].clone()
}

#[sqlx::test(migrations = false)]
async fn off_missing_storage_or_unknown_batch_never_calls_the_model(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let (run, _, mut body) = start(&ChatOnDevice::new(&device));
    assert!(
        device
            .get("/v1/features")
            .await
            .json()
            .await
            .get("folder")
            .is_none()
    );
    assert_eq!(
        device.put_run(run, &body).await.kind().await,
        "invalidRequest"
    );
    let enabled = Instance::start_with(&upstream, &pool, enable).await;
    let there = device.at(enabled.address).await;
    assert_eq!(
        there.get("/v1/features").await.json().await["folder"],
        json!(["folder-read"])
    );
    body["folder"]["batches"] = json!(["folder-create"]);
    assert_eq!(
        there.put_run(run, &body).await.kind().await,
        "invalidRequest"
    );
    body["folder"]["batches"] = json!(["folder-read"]);
    body.as_object_mut().unwrap().remove("store");
    assert_eq!(
        there.put_run(run, &body).await.kind().await,
        "invalidRequest"
    );
    assert_eq!(replies(&upstream), 0);
}

#[sqlx::test(migrations = false)]
async fn only_the_starting_device_can_answer_once(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let enabled = Instance::start_with(&upstream, &pool, enable).await;
    let there = device.at(enabled.address).await;
    let (chat, run, reply, step) = pending(&there).await;
    let path = format!("/v1/runs/{run}/folder");
    let wrong = json!({"token":"b".repeat(64)});
    assert_eq!(there.post_json(&path, &wrong).await.status, 404);
    assert_eq!(fetch(&device, run).await.status, 421);
    assert_eq!(
        fetch(&there, run).await.json().await["pending"]["step"],
        step
    );
    let mut result =
        json!({"token":"a".repeat(64),"result":{"step":Uuid::new_v4(),"text":"two apples"}});
    assert_eq!(there.post_json(&path, &result).await.status, 404);
    result["result"]["step"] = step;
    assert_eq!(there.post_json(&path, &result).await.status, 200);
    assert_eq!(there.post_json(&path, &result).await.status, 404);
    assert_eq!(there.ended(run).await["state"], "done");
    let answer = chat.read(&device, reply).await;
    assert_eq!(answer["parts"][1]["output"]["text"], "two apples");
    assert_eq!(text_of(&answer), "Two.");
    let calls = upstream.calls.lock().unwrap();
    let next = &calls.replies[1];
    assert!(next.to_string().contains("two apples"));
    assert!(!next.to_string().contains(&"a".repeat(64)));
    assert!(next["tools"].to_string().contains("web_search"));
}

#[sqlx::test(migrations = false)]
async fn stop_keeps_the_result_just_accepted(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let enabled = Instance::start_with(&upstream, &pool, enable).await;
    let there = device.at(enabled.address).await;
    let chat = ChatOnDevice::new(&there);
    // A second read keeps the model from finishing before the cancellation.
    let (run, reply, body) = scripted(&chat, json!(["folder_list", {"folder":0,"path":""}]));
    let step = announced(&there, &chat, run, reply, body).await;
    let result = json!({"token":"a".repeat(64),"result":{"step":step,"text":"two apples"}});
    let path = format!("/v1/runs/{run}/folder");
    assert_eq!(there.post_json(&path, &result).await.status, 200);
    assert_eq!(there.cancel(run).await.json().await["state"], "stopped");
    let stored = chat.read(&there, reply).await;
    assert_eq!(stored["parts"][1]["output"]["text"], "two apples");
    assert_eq!(fetch(&there, run).await.status, 404);
}

#[sqlx::test(migrations = false)]
async fn stop_silence_lost_lease_and_restart_end_dispatch(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let enabled = Instance::start_with(&upstream, &pool, enable).await;
    let there = device.at(enabled.address).await;
    let (_, run, _, _) = pending(&there).await;
    assert_eq!(there.cancel(run).await.json().await["state"], "stopped");
    assert_eq!(fetch(&there, run).await.status, 404);

    let impatient = Instance::start_with(&upstream, &pool, |config| {
        enable(config);
        config.timing.folder_within = Duration::from_millis(300);
    })
    .await;
    let quick = device.at(impatient.address).await;
    let (run, _, body) = start(&ChatOnDevice::new(&quick));
    assert_eq!(quick.put_run(run, &body).await.status, 201);
    assert_eq!(quick.ended(run).await["error"], "timeout");
    assert_eq!(fetch(&quick, run).await.status, 404);

    let (_, run, _, _) = pending(&there).await;
    sqlx::query("update runs set lease_until = now() - interval '1 second' where id = $1")
        .bind(run)
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(fetch(&there, run).await.status, 404);
    assert_eq!(device.ended(run).await["state"], "interrupted");

    let (chat, run, reply, _) = pending(&there).await;
    drop(enabled);
    assert_eq!(device.ended(run).await["state"], "interrupted");
    assert_eq!(fetch(&device, run).await.status, 404);
    assert_eq!(
        chat.read(&device, reply).await["parts"][1]["state"],
        "input-available"
    );
    assert_eq!(replies(&upstream), 4);
}

#[sqlx::test(migrations = false)]
async fn a_failed_pending_write_never_announces_a_step(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let enabled = Instance::start_with(&upstream, &pool, enable).await;
    let there = device.at(enabled.address).await;
    let chat = ChatOnDevice::new(&device);
    let (run, reply, body) = start(&chat);
    // Fail just the first update of the reply. A sequence survives rollback.
    for sql in [
        "create sequence updates",
        "create function reject_step() returns trigger language plpgsql as
         $$ begin if nextval('updates') = 1 then raise exception 'write failed'; end if; return new; end $$",
        "create trigger fail before update on records for each row when (new.revision = 2) execute function reject_step()",
    ] {
        sqlx::query(sql).execute(&pool).await.unwrap();
    }
    assert_eq!(there.put_run(run, &body).await.status, 201);
    let events = there.follow(run, 0).await.events().await;
    assert_eq!(there.ended(run).await["state"], "failed");
    assert!(!json!(events).to_string().contains("folder_read"));
    assert!(
        !chat
            .read(&device, reply)
            .await
            .to_string()
            .contains("folder_read")
    );
    assert_eq!(fetch(&there, run).await.status, 404);
    assert_eq!(replies(&upstream), 1);
}

#[sqlx::test(migrations = false)]
async fn twenty_documents_leave_room_for_web_and_follow_up_ranges(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let enabled = Instance::start_with(&upstream, &pool, enable).await;
    let there = device.at(enabled.address).await;
    let chat = ChatOnDevice::new(&there);
    let mut script = vec![json!(["folder_list", {"folder":0, "path":""}])];
    for n in 1..=20 {
        script.push(
            json!(["folder_read", {"folder":0,"path":format!("{n}.txt"),"start":5,"length":8}]),
        );
    }
    script.push(json!(["say", "Read twenty."]));
    let (run, reply, mut body) = chat.first_run("worker", &json!(script).to_string());
    body["title"] = false.into();
    body["search"] = true.into();
    body["folder"] = json!({"names":["Notes"],"batches":["folder-read"],"token":"a".repeat(64)});
    assert_eq!(there.put_run(run, &body).await.status, 201);
    let mut stream = there.follow(run, 0).await;
    let mut count = 0;
    while let Some(event) = stream.event().await {
        let event = &event["event"];
        if event["type"] == "end" {
            break;
        }
        if event["type"] != "tool" && event["type"] != "snapshot" {
            continue;
        }
        let pending = fetch(&there, run).await.json().await["pending"].take();
        if pending.is_null() {
            continue;
        }
        if count > 0 {
            assert_eq!(pending["input"]["start"], 5);
            assert_eq!(pending["input"]["length"], 8);
        }
        let result = json!({"token":"a".repeat(64),"result":{"step":pending["step"],"text":"a".repeat(8190)}});
        assert_eq!(
            there
                .post_json(&format!("/v1/runs/{run}/folder"), &result)
                .await
                .status,
            200
        );
        count += 1;
    }
    assert_eq!(count, 21);
    assert_eq!(text_of(&chat.read(&there, reply).await), "Read twenty.");
    let calls = upstream.calls.lock().unwrap();
    let tools = calls.replies.last().unwrap()["tools"].to_string();
    for name in [
        "web_search",
        "folder_read",
        "column",
        "page",
        "sheet",
        "offset",
    ] {
        assert!(tools.contains(name), "{name}");
    }
}

#[sqlx::test(migrations = false)]
async fn out_of_folder_steps_never_sends_a_folder_query_to_the_web(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let enabled = Instance::start_with(&upstream, &pool, enable).await;
    let there = device.at(enabled.address).await;
    let chat = ChatOnDevice::new(&there);
    // Invalid arguments count too. No desktop result is needed for these.
    let mut script = vec![json!(["folder_read", {}]); 32];
    script.push(json!(["folder_search", {"folder":0,"by":"text","query":"notes","path":""}]));
    let (run, _, mut body) = chat.first_run("worker", &json!(script).to_string());
    body["title"] = false.into();
    body["search"] = true.into();
    body["folder"] = json!({"names":["Notes"],"batches":["folder-read"],"token":"a".repeat(64)});
    assert_eq!(there.put_run(run, &body).await.status, 201);
    assert_eq!(there.ended(run).await["state"], "done");
    let calls = upstream.calls.lock().unwrap();
    assert_eq!(calls.replies.len(), 33);
    let last = calls.replies.last().unwrap()["tools"].to_string();
    assert!(!last.contains("folder_search") && last.contains("web_search"));
    assert!(calls.searches.is_empty());
}

#[sqlx::test(migrations = false)]
async fn document_steps_are_scoped_to_this_question(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let script = json!([
        ["document_edit", {"old":"missing","text":"short"}],
        ["document_read", {}],
        ["document_write", {"text":"a fresh draft"}],
        ["say", "I shortened the letter."]
    ]);
    let (run, reply, mut body) = chat.first_run("worker", &script.to_string());
    body["title"] = false.into();
    body["document"] = json!({"open":true,"token":"a".repeat(64)});
    for (docs, writes) in [(false, true), (true, false), (true, true)] {
        let instance = Instance::start_with(&upstream, &pool, move |config| {
            config.documents = docs;
            config.document_writes = writes;
        })
        .await;
        let there = device.at(instance.address).await;
        let features = there.get("/v1/features").await.json().await;
        assert_eq!(features["documents"]["write"] == true, docs && writes);
        if !docs || !writes {
            assert_eq!(
                there.put_run(run, &body).await.kind().await,
                "invalidRequest"
            );
            continue;
        }
        assert_eq!(there.put_run(run, &body).await.status, 201);
        let mut stream = there.follow(run, 0).await;
        let path = format!("/v1/runs/{run}/folder");
        for (name, text) in [
            ("document_edit", "Read again"),
            ("document_read", "recent typing"),
            ("document_write", "saved"),
        ] {
            let mut writing = 0;
            loop {
                let event = stream.event().await.unwrap();
                let hint = &event["event"];
                if hint["type"] == "document_writing" {
                    assert_eq!(*hint, json!({"type": "document_writing"}));
                    writing += 1;
                }
                if hint["type"] == "tool" {
                    assert_eq!(writing, usize::from(name != "document_read"));
                    break;
                }
                if hint["parts"]
                    .as_array()
                    .and_then(|parts| parts.last())
                    .is_some_and(|part| part["name"] == name && part["state"] == "input-available")
                {
                    break;
                }
            }
            let pending = fetch(&there, run).await.json().await["pending"].take();
            assert_eq!(pending["name"], name);
            let mut answer =
                json!({"token":"a".repeat(64),"result":{"step":pending["step"],"text":text}});
            if name == "document_edit" {
                assert_eq!(pending["input"]["old"], "missing");
                answer["result"]["error"] = "invalid".into();
            }
            assert_eq!(there.post_json(&path, &answer).await.status, 200);
            assert_eq!(there.post_json(&path, &answer).await.status, 404);
        }
        assert_eq!(there.ended(run).await["state"], "done");
        let stored = chat.read(&there, reply).await;
        assert_eq!(text_of(&stored), "I shortened the letter.");
        for private in ["recent typing", "a fresh draft", "missing"] {
            assert!(!stored["parts"].to_string().contains(private));
        }
        let calls = upstream.calls.lock().unwrap();
        assert!(
            calls.replies[2]["messages"]
                .to_string()
                .contains("recent typing")
        );
        assert!(
            !calls.replies[0]["tools"]
                .to_string()
                .contains("folder_read")
        );
    }
}

#[sqlx::test(migrations = false)]
async fn a_closed_app_leaves_the_draft_in_the_reply(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let server = Instance::start_with(&upstream, &pool, |config| {
        config.documents = true;
        config.document_writes = true;
        config.timing.folder_within = Duration::from_millis(300);
    })
    .await;
    let there = device.at(server.address).await;
    let chat = ChatOnDevice::new(&there);
    let script = json!([
        ["document_create", {"text":"Dear reader"}],
        ["say", "Dear reader"]
    ]);
    let (run, reply, mut body) = chat.first_run("worker", &script.to_string());
    body["title"] = false.into();
    body["document"] = json!({"open":false,"token":"a".repeat(64)});
    assert_eq!(there.put_run(run, &body).await.status, 201);
    assert_eq!(there.ended(run).await["state"], "done");
    assert_eq!(text_of(&chat.read(&there, reply).await), "Dear reader");
    let calls = upstream.calls.lock().unwrap();
    let next = &calls.replies[1];
    assert!(!next["tools"].to_string().contains("document_"));
    assert!(next["messages"].to_string().contains("in the reply"));
}

fn writing(config: &mut Config) {
    enable(config);
    config.folder.push(chat_service::FolderBatch::Create);
    config.timing.folder_within = Duration::from_millis(600);
}

fn creation(chat: &ChatOnDevice) -> (Uuid, Uuid, Value) {
    let script = json!([["folder_create",{"folder":0,"path":"report.md","content":"x".repeat(5100)}],["say","Saved."]]);
    let (run, reply, mut body) = chat.first_run("worker", &script.to_string());
    body["title"] = false.into();
    body["folder"] =
        json!({"names":["Notes"],"batches":["folder-read","folder-create"],"token":"a".repeat(64)});
    (run, reply, body)
}

#[sqlx::test(migrations = false)]
async fn creation_requires_both_batches_at_both_ends(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let read = Instance::start_with(&upstream, &pool, enable).await;
    let incomplete = Instance::start_with(&upstream, &pool, |config| {
        config.folder = vec![chat_service::FolderBatch::Create]
    })
    .await;
    let there = device.at(incomplete.address).await;
    let (run, _, mut body) = creation(&ChatOnDevice::new(&device));
    assert!(
        there
            .get("/v1/features")
            .await
            .json()
            .await
            .get("folder")
            .is_none()
    );
    for remote in [&device, &there, &device.at(read.address).await] {
        assert_eq!(
            remote.put_run(run, &body).await.kind().await,
            "invalidRequest"
        );
    }
    let both = Instance::start_with(&upstream, &pool, writing).await;
    let there = device.at(both.address).await;
    assert_eq!(
        there.get("/v1/features").await.json().await["folder"],
        body["folder"]["batches"]
    );
    body["folder"]["batches"] = json!(["folder-create"]);
    assert_eq!(
        there.put_run(run, &body).await.kind().await,
        "invalidRequest"
    );
    assert_eq!(replies(&upstream), 0);
    body["folder"]["batches"] = json!(["folder-read"]);
    assert_eq!(there.put_run(run, &body).await.status, 201);
    assert_eq!(there.ended(run).await["state"], "done");
    assert!(
        !upstream.calls.lock().unwrap().replies[0]["tools"]
            .to_string()
            .contains("folder_create")
    );
    assert_eq!(fetch(&there, run).await.status, 404);
}

#[sqlx::test(migrations = false)]
async fn manual_review_renews_only_a_live_creation_and_reconnect_gets_the_same_step(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let both = Instance::start_with(&upstream, &pool, writing).await;
    let there = device.at(both.address).await;
    for finish in [true, false] {
        let chat = ChatOnDevice::new(&there);
        let (run, reply, body) = creation(&chat);
        assert_eq!(there.put_run(run, &body).await.status, 201);
        let mut stream = there.follow(run, 0).await;
        let pending = loop {
            let _ = stream.event().await.unwrap();
            let step = fetch(&there, run).await.json().await["pending"].take();
            if !step.is_null() {
                break step;
            }
        };
        drop(stream);
        assert_eq!(pending["name"], "folder_create");
        assert_eq!(pending["input"]["content"], "x".repeat(5100));
        assert_eq!(
            chat.read(&there, reply).await["parts"][1]["callId"],
            pending["step"]
        );
        if finish {
            for _ in 0..4 {
                tokio::time::sleep(Duration::from_millis(190)).await;
                assert_eq!(
                    fetch(&there, run).await.json().await["pending"]["step"],
                    pending["step"]
                );
            }
            let result =
                json!({"token":"a".repeat(64),"result":{"step":pending["step"],"text":"Created."}});
            assert_eq!(
                there
                    .post_json(&format!("/v1/runs/{run}/folder"), &result)
                    .await
                    .status,
                200
            );
            assert_eq!(there.ended(run).await["state"], "done");
            assert_eq!(
                chat.read(&there, reply).await["parts"][1]["output"]["text"],
                "Created."
            );
        } else {
            assert_eq!(there.ended(run).await["error"], "timeout");
        }
        assert_eq!(fetch(&there, run).await.status, 404);
    }
}

#[sqlx::test(migrations = false)]
async fn an_occupied_name_leaves_all_eight_files_available(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let both = Instance::start_with(&upstream, &pool, |config| {
        enable(config);
        config.folder.push(chat_service::FolderBatch::Create);
    })
    .await;
    let there = device.at(both.address).await;
    let chat = ChatOnDevice::new(&there);
    let mut script: Vec<_> = (0..10)
        .map(|n| json!(["folder_create",{"folder":0,"path":format!("{n}.txt"),"content":"x"}]))
        .collect();
    script.push(json!(["say", "Done."]));
    let (run, reply, mut body) = chat.first_run("worker", &json!(script).to_string());
    body["title"] = false.into();
    body["folder"] =
        json!({"names":["Notes"],"batches":["folder-read","folder-create"],"token":"a".repeat(64)});
    assert_eq!(there.put_run(run, &body).await.status, 201);
    let mut stream = there.follow(run, 0).await;
    let mut count = 0;
    while let Some(event) = stream.event().await {
        let event = &event["event"];
        if event["type"] == "end" {
            break;
        }
        if event["type"] != "tool" && event["type"] != "snapshot" {
            continue;
        }
        let pending = fetch(&there, run).await.json().await["pending"].take();
        if pending.is_null() {
            continue;
        }
        assert_eq!(pending["input"]["path"], format!("{count}.txt"));
        let mut result = json!({"step":pending["step"],"text":"Created."});
        if count == 0 {
            result["error"] = "refused".into();
            result["text"] = "Name already in use. The existing file was left unchanged.".into();
        }
        let body = json!({"token":"a".repeat(64),"result":result});
        assert_eq!(
            there
                .post_json(&format!("/v1/runs/{run}/folder"), &body)
                .await
                .status,
            200
        );
        count += 1;
    }
    assert_eq!(count, 9);
    assert_eq!(text_of(&chat.read(&there, reply).await), "Done.");
    let calls = upstream.calls.lock().unwrap();
    assert!(
        calls.replies[1]["messages"]
            .to_string()
            .contains("The existing file was left unchanged")
    );
    assert!(
        calls.replies[8]["tools"]
            .to_string()
            .contains("folder_create")
    );
    assert!(
        !calls.replies[9]["tools"]
            .to_string()
            .contains("folder_create")
    );
}
