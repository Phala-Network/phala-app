//! What one user can take, and what is refused.

use std::time::Instant;

use crate::*;

#[sqlx::test(migrations = false)]
async fn limits_hold_for_runs_too(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let start_run = async |start: &Value| {
        let answer = device.put_run(Uuid::now_v7(), start).await;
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
    device.put_run(run, &start).await;
    device.ended(run).await;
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
    // Who had to wait for any of that would wait 5 s.
    let at_once = Duration::from_secs(4);
    let began = Instant::now();
    let (chat, his, reply) = begin(&bob, "quick").await;
    let ended = bob.follow(his, 0).await.events().await;
    assert_eq!(ended.last().unwrap()["event"]["state"], "done");
    assert!(began.elapsed() < at_once);
    assert_eq!(text_of(&chat.read(&bob, reply).await), words(5));
    // Longer than a lease lasts, and than anybody waits for a connection.
    let (chat, his, reply) = begin(&bob, "slow").await;
    while began.elapsed() < Duration::from_secs(6) {
        let asked = Instant::now();
        let chat = ChatOnDevice::new(&bob);
        let path = format!("/v1/chats/{}", chat.id);
        assert_eq!(bob.put(&path, &chat.created()).await.status, 204);
        assert!(asked.elapsed() < at_once);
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
                    let path = format!("/v1/vaults/{}", only_key.vault);
                    only_key.put(&path, &only_key.new_vault(&json!([]))).await
                } else {
                    let chat = ChatOnDevice::new(&thief);
                    let path = format!("/v1/chats/{}", chat.id);
                    thief.put(&path, &chat.created()).await
                };
                answer.status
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
    let served = async |device: &Device| {
        let asked = Instant::now();
        assert_eq!(device.get("/v1/vault").await.status, 200);
        assert_eq!(start(device, "quick").await.1, 201);
        assert_eq!(stop_unknown(device).await, 200);
        asked.elapsed()
    };
    // Another device of the owner, which has signed in and has no account key yet.
    let sign_in = async {
        let asked = Instant::now();
        let device = Device::new(&owner.instance, "redpill", "sk-alice.phone").await;
        assert_ne!(device.vaults().await.len(), 0);
        asked.elapsed()
    };
    // As fast as somebody whose key was not stolen, on this machine and now.
    let (owned_in, signed_in, usual) = tokio::join!(served(&owner), sign_in, served(&stranger));
    assert!(owned_in.max(signed_in) < usual + Duration::from_secs(2));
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
    device.put_run(run, &start).await;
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
