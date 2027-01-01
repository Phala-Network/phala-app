//! What one user can take, and what is refused.

use std::time::Instant;

use crate::*;

#[sqlx::test(migrations = false)]
async fn limits_hold_for_runs_too(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let start_run = async |start: &Value| {
        let answer = device.put_run(Uuid::now_v7(), start).await;
        (answer.status, answer.kind().await)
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
    let id = Uuid::now_v7();
    let other = format!("/v1/chats/{id}");
    device.put(&other, &chat.created()).await;
    assert_eq!(stored_bytes().await, 60);
    // What is small counts as much as it takes to store it.
    let small = json!({ "revision": 1, "ciphertext": "AAAA" });
    let record = format!("{other}/records/{}", Uuid::now_v7());
    assert_eq!(device.put(&record, &small).await.status, 200);
    let blob = format!("{other}/blobs/{}", Uuid::now_v7());
    assert_eq!(device.send("PUT", &blob, b"small").await.status, 204);
    assert_eq!(stored_bytes().await, 60 + 2 * 4096);
    assert_eq!(device.delete(&blob).await.status, 204);
    assert_eq!(stored_bytes().await, 60 + 2 * 4096);
    device.delete_chat(id).await;
    // What is hidden counts until it is gone.
    assert_eq!(stored_bytes().await, 60 + 2 * 4096);
    days_later(&pool, 8).await;
    assert_eq!(stored_bytes().await, 0);

    // A reply is cut off where its record is full, however it is written.
    let (run, reply, start) = chat.first_run("noisy", "Hello");
    device.run(run, &start).await;
    let sealed = chat.stored(&device, reply).await;
    let size = sealed["ciphertext"].as_str().unwrap().len() / 4 * 3;
    assert!((300_000..1024 * 1024).contains(&size), "{size}");
    assert_eq!(chat.open(&sealed).unwrap()["value"]["truncated"], true);
}

/// Stops a run that never was.
async fn stop_unknown(device: &Device) -> u16 {
    device.cancel(Uuid::now_v7()).await.status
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
    assert_eq!(device.cancel(runs[3]).await.status, 200);
    assert_eq!(start(&device, "quick").await.1, 201);
    // Five were started. Ids that were stopped before their start count too.
    for number in 5..20 {
        assert_eq!(stop_unknown(&device).await, 200, "{number}");
    }
    assert_eq!(stop_unknown(&device).await, 429);
}

#[sqlx::test(migrations = false)]
async fn a_run_keeps_to_its_own_limit_and_takes_no_place_from_messages(pool: PgPool) {
    let (_upstream, _home, device) = setup(&pool).await;
    let features = device.get("/v1/features").await.json().await;
    let most = json!({ "maxSeconds": 60, "maxBytes": 16384 });
    assert_eq!(features["limit"], most);
    let limited = |model: &str, seconds: u64, bytes: usize| {
        json!({
            "model": model,
            "messages": [{ "role": "user", "content": "Hello" }],
            "limit": { "seconds": seconds, "bytes": bytes },
        })
    };
    let begin = async |start: &Value| {
        let run = Uuid::now_v7();
        let answer = device.put_run(run, start).await;
        (run, answer.status, answer.kind().await)
    };
    // Nobody follows them or stops them.
    let (timed, status, _) = begin(&limited("endless", 3, 16384)).await;
    assert_eq!(status, 201);
    let (filled, status, _) = begin(&limited("endless", 60, 1000)).await;
    assert_eq!(status, 201);
    for _ in 0..2 {
        assert_eq!(begin(&limited("endless", 3, 16384)).await.1, 201);
    }
    // Four at once, beside the four of messages.
    let small = limited("quick", 60, 1000);
    let (_, status, kind) = begin(&small).await;
    assert_eq!((status, kind), (409, json!("busy")));
    for _ in 0..4 {
        assert_eq!(start(&device, "endless").await.1, 201);
    }
    let ended = async |run: Uuid| loop {
        let now = device.get(&format!("/v1/runs/{run}")).await.json().await;
        if now["state"] != "running" {
            break (now["state"].clone(), now["error"].clone());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert_eq!(ended(filled).await, (json!("done"), Value::Null));
    assert_eq!(ended(timed).await, (json!("failed"), json!("timeout")));
    // All of it is used by the first thought, and the model says nothing more.
    let (used, status, _) = begin(&limited("stuck", 60, "Thinking.".len())).await;
    assert_eq!(status, 201);
    let soon = tokio::time::timeout(Duration::from_secs(10), ended(used));
    assert_eq!(soon.await.unwrap(), (json!("done"), Value::Null));
    let events = device.follow(filled, 0).await.events().await;
    // Whoever comes later gets what was there as one event.
    let length = |part: &Value| part["text"].as_str().map_or(0, str::len);
    let written: usize = events
        .iter()
        .map(|event| {
            let parts = event["event"]["parts"].as_array();
            length(&event["event"]) + parts.map_or(0, |parts| parts.iter().map(length).sum())
        })
        .sum();
    assert!((900..=1000).contains(&written), "{written}");
    assert!(
        events
            .iter()
            .any(|event| event["event"]["truncated"] == true)
    );

    // Twenty a minute, and none of them counts for a message. Five were started.
    for number in 5..20 {
        let (run, status, _) = begin(&small).await;
        assert_eq!(status, 201, "{number}");
        ended(run).await;
    }
    assert_eq!(begin(&small).await.1, 429);
    for number in 4..20 {
        assert_eq!(stop_unknown(&device).await, 200, "{number}");
    }
    assert_eq!(stop_unknown(&device).await, 429);
}

#[sqlx::test(migrations = false)]
async fn what_is_only_offered_gives_way(pool: PgPool) {
    let (_upstream, _home, device) = setup(&pool).await;
    let begin = async |model: &str, yields: bool| {
        let run = Uuid::now_v7();
        let start = json!({
            "model": model,
            "messages": [{ "role": "user", "content": "Hello" }],
            "limit": { "seconds": 60, "bytes": 16384, "yields": yields },
        });
        (run, device.put_run(run, &start).await.status)
    };
    let state = async |run: Uuid| {
        let run = device.get(&format!("/v1/runs/{run}")).await.json().await;
        run["state"].clone()
    };
    let (needed, _) = begin("stuck", false).await;
    let mut offered = Vec::new();
    for _ in 0..3 {
        offered.push(begin("stuck", true).await.0);
    }
    // One more of its kind finds no place, and one that is needed takes the oldest's.
    assert_eq!(begin("stuck", true).await.1, 409);
    assert_eq!(begin("stuck", false).await.1, 201);
    assert_eq!(state(offered[0]).await, "stopped");
    for run in [needed, offered[1], offered[2]] {
        assert_eq!(state(run).await, "running");
    }
    for _ in 0..2 {
        assert_eq!(begin("stuck", false).await.1, 201);
    }
    // Now nobody is left who would yield.
    assert_eq!(begin("quick", false).await.1, 409);
    assert_eq!(device.cancel(needed).await.status, 200);

    // Seven were started. The last ten of a minute are kept.
    for number in 7..10 {
        let (run, status) = begin("quick", true).await;
        assert_eq!(status, 201, "{number}");
        device.ended(run).await;
    }
    assert_eq!(begin("quick", true).await.1, 429);
    assert_eq!(begin("quick", false).await.1, 201);
}

#[sqlx::test(migrations = false)]
async fn only_a_small_run_on_the_side_has_a_limit(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let (_, _, stored) = ChatOnDevice::new(&device).first_run("quick", "Hello");
    for (member, value) in [
        ("limit", json!({ "seconds": 61, "bytes": 1 })),
        ("limit", json!({ "seconds": 1, "bytes": 16385 })),
        ("limit", json!({ "seconds": 0, "bytes": 1 })),
        ("limit", json!({ "seconds": 1 })),
        ("title", json!(true)),
        ("search", json!(true)),
        ("parts", json!([])),
        ("store", stored["store"].clone()),
    ] {
        let mut start = json!({
            "model": "quick",
            "messages": [{ "role": "user", "content": "Hello" }],
            "limit": { "seconds": 60, "bytes": 1000 },
        });
        start[member] = value;
        let answer = device.put_run(Uuid::now_v7(), &start).await;
        assert_eq!(answer.status, 400, "{member}");
        assert_eq!(answer.kind().await, "invalidRequest", "{member}");
    }
    assert_eq!(replies(&upstream), 0);
}

#[sqlx::test(migrations = false)]
async fn who_keeps_vaults_busy_keeps_nobody_else_waiting(pool: PgPool) {
    let (_upstream, _home, bob) = setup(&pool).await;
    let begin = async |device: &Device, model: &str| {
        let chat = ChatOnDevice::new(device);
        let (run, reply, start) = chat.first_run(model, "Hello");
        let started = device.put_run(run, &start).await;
        assert_eq!(started.status, 201);
        (chat, run, reply)
    };
    // More vaults than there are connections to save replies, and with three
    // requests for each, more than twice as many as there are for requests.
    let mut others = Vec::new();
    for number in 0..12 {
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
                let path = chat.path();
                // Told to come back, they do, at once.
                loop {
                    let answer = other.put(&path, &chat.created()).await;
                    assert!([429, 503].contains(&answer.status), "{}", answer.status);
                    assert_eq!(answer.json().await["error"]["retry_after"], 5);
                }
            })
        })
        .collect();
    tokio::time::sleep(Duration::from_millis(300)).await;
    // Who had to wait for any of that would be refused too.
    let began = Instant::now();
    let (chat, his, reply) = begin(&bob, "quick").await;
    let ended = bob.follow(his, 0).await.events().await;
    assert_eq!(ended.last().unwrap()["event"]["state"], "done");
    assert_eq!(text_of(&chat.read(&bob, reply).await), words(5));
    // Longer than a lease lasts, and than anybody waits for a connection.
    let (chat, his, reply) = begin(&bob, "slow").await;
    while began.elapsed() < Duration::from_secs(6) {
        ChatOnDevice::made(&bob).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(bob.ended(his).await["state"], "done");
    assert_eq!(text_of(&chat.read(&bob, reply).await), words(100));
    still_wait(waiting);
    busy.rollback().await.unwrap();
    assert_eq!(others[0].get("/v1/vault").await.status, 200);
}

/// Asks for the blobs of a vault until that is refused, and reads nothing of them. They are
/// made so large that few are enough: who is silent for 20 s is given up.
async fn read_nothing(pool: &PgPool, device: &Device, path: &str) -> Vec<Answer> {
    sqlx::query("update blobs set ciphertext = $2 where vault_id = $1")
        .bind(device.vault)
        .bind(vec![7_u8; 30 * 1024 * 1024])
        .execute(pool)
        .await
        .unwrap();
    let mut unread = Vec::new();
    loop {
        let answer = device.get(path).await;
        if answer.status != 200 {
            assert_eq!(answer.status, 429);
            return unread;
        }
        unread.push(answer);
        assert!(unread.len() < 20, "nothing is counted");
    }
}

#[sqlx::test(migrations = false)]
async fn who_stole_a_sign_in_key_keeps_its_owner_from_nothing(pool: PgPool) {
    let (_upstream, _home, owner) = setup(&pool).await;
    let image = vec![7; 10 * 1024 * 1024];
    let store_image = async |device: &Device| {
        let chat = ChatOnDevice::made(device).await;
        let path = chat.path();
        let blob = format!("{path}/blobs/{}", Uuid::now_v7());
        assert_eq!(device.send("PUT", &blob, &image).await.status, 204);
        blob
    };
    let owned = store_image(&owner).await;
    // Whoever has the key may make a vault, and then shows a secret like anybody.
    let thief = owner.with_other_vault([3; 32]);
    thief.make_vault().await;
    let own = store_image(&thief).await;
    for _ in 0..4 {
        assert_eq!(start(&thief, "endless").await.1, 201);
    }
    assert_eq!(start(&thief, "endless").await.2, "busy");
    while stop_unknown(&thief).await == 200 {}
    let _unread = read_nothing(&pool, &thief, &own).await;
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
                loop {
                    let answer = if number % 2 == 0 {
                        let path = format!("/v1/vaults/{}", only_key.vault);
                        only_key.put(&path, &only_key.new_vault(&json!([]))).await
                    } else {
                        let chat = ChatOnDevice::new(&thief);
                        let path = chat.path();
                        thief.put(&path, &chat.created()).await
                    };
                    assert!([409, 429, 503].contains(&answer.status));
                }
            })
        })
        .collect();
    // Until the thief's own requests wait: all that the key alone may do is taken.
    let only_key = thief_of(&owner);
    let soon = Duration::from_secs(2);
    while tokio::time::timeout(soon, only_key.get("/v1/vaults"))
        .await
        .is_ok()
    {}
    // Who had to wait behind them would be refused like them.
    let served = async {
        assert_eq!(owner.get("/v1/vault").await.status, 200);
        assert_eq!(start(&owner, "quick").await.1, 201);
        assert_eq!(stop_unknown(&owner).await, 200);
    };
    // Another device of the owner, which has signed in and has no account key yet.
    let sign_in = async {
        let device = Device::new(&owner.instance, "redpill", "sk-alice.phone").await;
        assert_ne!(device.vaults().await.len(), 0);
    };
    tokio::join!(served, sign_in);
    assert!(owner.get(&owned).await.bytes().await == image);
    still_wait(waiting);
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
    let chat_path = chat.path();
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
    let end = device.run(run, &start).await;
    assert_eq!(
        (&end["state"], &end["error"]),
        (&json!("failed"), &json!("service"))
    );
    assert_eq!(chat.read(&device, reply).await["status"], "error");
    until_stopped(&upstream).await;
}
