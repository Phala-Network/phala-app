//! The bin, dates of deletion, and messages that are erased.

use sqlx::postgres::PgListener;

use crate::compaction::{Answered, cursor};
use crate::*;

fn in_hours(hours: i64) -> String {
    let format = &time::format_description::well_known::Rfc3339;
    let time = time::OffsetDateTime::now_utc() + time::Duration::hours(hours);
    time.format(format).unwrap()
}

/// How far ahead a time in an answer is.
fn hours_ahead(value: &Value) -> i64 {
    let format = &time::format_description::well_known::Rfc3339;
    let time = time::OffsetDateTime::parse(value.as_str().unwrap(), format).unwrap();
    ((time - time::OffsetDateTime::now_utc()).as_seconds_f64() / 3600.0).round() as i64
}

async fn chat_of(device: &Device, chat: Uuid) -> Value {
    device.changes(&format!("chat={chat}")).await["chats"][0].clone()
}

#[sqlx::test(migrations = false)]
async fn a_chat_in_the_bin_keeps_everything_and_takes_nothing(pool: PgPool) {
    let (_, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let (run, reply, start) = chat.first_run("slow", "Hello");
    device.put_run(run, &start).await;
    let bin = format!("/v1/chats/{}/bin", chat.id);
    let binned = device.send("PUT", &bin, b"").await;
    assert_eq!(binned.status, 200);
    let mut binned = binned.json().await;
    assert_eq!(hours_ahead(&binned["binned_until"]), 30 * 24);
    let before = binned.as_object_mut().unwrap().remove("before");
    assert!(before.unwrap().as_i64() < binned["seq"].as_i64());
    // Again changes nothing, and other devices learn of it.
    let mut again = device.send("PUT", &bin, b"").await.json().await;
    let before = again.as_object_mut().unwrap().remove("before");
    assert_eq!(before, Some(binned["seq"].clone()));
    assert_eq!(again, binned);
    assert_eq!(chat_of(&device, chat.id).await, binned);

    // What was under way is saved, and nothing new is taken.
    assert_eq!(device.ended(run).await["state"], "done");
    assert_eq!(text_of(&chat.read(&device, reply).await), words(100));
    let revision = chat.stored(&device, reply).await["revision"]
        .as_i64()
        .unwrap()
        + 1;
    let write =
        json!({ "revision": revision, "ciphertext": chat.seal(reply, revision, &json!({})) });
    let record = format!("/v1/chats/{}/records/{reply}", chat.id);
    assert_eq!(device.put(&record, &write).await.kind().await, "binned");
    let blob = format!("/v1/chats/{}/blobs/{}", chat.id, Uuid::now_v7());
    assert_eq!(
        device.send("PUT", &blob, b"image").await.kind().await,
        "binned"
    );
    let (next, _, start) = chat.first_run("quick", "Hello");
    let next = format!("/v1/runs/{next}");
    assert_eq!(device.put(&next, &start).await.kind().await, "binned");

    let restored = device.delete(&bin).await;
    assert_eq!(restored.status, 200);
    assert_eq!(restored.json().await.get("binned_until"), None);
    assert_eq!(device.put(&record, &write).await.status, 200);

    // The settings stay, and what is gone does not come back.
    let settings = format!("/v1/chats/{}", device.vault);
    device.put(&settings, &chat.created()).await;
    let refused = device.send("PUT", &format!("{settings}/bin"), b"").await;
    assert_eq!(refused.kind().await, "invalidRequest");
    assert_eq!(device.send("PUT", &bin, b"").await.status, 200);
    assert_eq!(
        device
            .delete(&format!("{settings}?state=1"))
            .await
            .kind()
            .await,
        "invalidRequest"
    );
    assert_eq!(device.delete_chat(chat.id).await.status, 204);
    assert_eq!(device.delete(&bin).await.status, 404);
    assert_eq!(device.send("PUT", &bin, b"").await.status, 404);
}

#[sqlx::test(migrations = false)]
async fn a_chat_has_a_date_at_least_a_day_ahead(pool: PgPool) {
    let (_, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let (run, _, mut start) = chat.first_run("quick", "Hello");
    start["store"]["delete_at"] = in_hours(100).into();
    device.run(run, &start).await;
    let date = async || chat_of(&device, chat.id).await["delete_at"].clone();
    assert_eq!(hours_ahead(&date().await), 100);
    // A run that names no date leaves it.
    let (run, _, start) = chat.first_run("quick", "Hello");
    assert_eq!(device.put_run(run, &start).await.status, 201);
    device.ended(run).await;
    assert_eq!(hours_ahead(&date().await), 100);

    let other = ChatOnDevice::new(&device);
    device.put(&other.path(), &other.created()).await;
    let set = async |dates: Value| {
        let body = json!({ "chats": dates });
        device.post_json("/v1/chats/delete-at", &body).await
    };
    let states = (
        device.state_of(chat.id).await,
        device.state_of(other.id).await,
    );
    let dates = json!([
        { "id": chat.id, "state": states.0, "delete_at": null },
        { "id": Uuid::now_v7(), "state": 1, "delete_at": in_hours(50) },
        { "id": other.id, "state": states.1, "delete_at": in_hours(-50) },
    ]);
    let now = set(dates).await.json().await["chats"].clone();
    assert_eq!(
        now.as_array().unwrap().len(),
        2,
        "the unknown one is missing"
    );
    let found = |id: Uuid| {
        let mut chats = now.as_array().unwrap().iter();
        chats.find(|chat| chat["id"] == json!(id)).unwrap()["delete_at"].clone()
    };
    assert_eq!(found(chat.id), Value::Null);
    assert_eq!(hours_ahead(&found(other.id)), 24);
    assert_eq!(date().await, Value::Null);
    assert_eq!(
        chat_of(&device, other.id).await["delete_at"],
        found(other.id)
    );

    // One that was written in since is passed over, and a repeated one is set already.
    let late = json!([
        { "id": chat.id, "state": states.0, "delete_at": null },
        { "id": other.id, "state": states.1, "delete_at": in_hours(70) },
    ]);
    let now = set(late).await.json().await["chats"].clone();
    assert_eq!(now.as_array().unwrap().len(), 1);
    assert_eq!(now[0]["id"], json!(chat.id));
    assert_eq!(date().await, Value::Null);

    let settings = json!([{ "id": device.vault, "state": 1, "delete_at": in_hours(50) }]);
    assert_eq!(set(settings).await.kind().await, "invalidRequest");
    let many = vec![json!({ "id": Uuid::nil(), "state": 1, "delete_at": null }); 1001];
    assert_eq!(set(many.into()).await.kind().await, "tooLarge");
}

/// An erasure of the question of a chat, with a form of it that holds nothing.
fn erasure(answered: &Answered, state: i64) -> Value {
    let shell = json!({ "version": 1, "value": { "erased": true } });
    let id = answered.question;
    json!({
        "state": state,
        "messages": [{ "id": id, "revision": 2, "ciphertext": answered.chat.seal(id, 2, &shell) }],
    })
}

async fn erase(device: &Device, chat: &ChatOnDevice, erasure: &Value) -> Answer {
    let path = format!("/v1/chats/{}/erase", chat.id);
    device.post_json(&path, erasure).await
}

#[sqlx::test(migrations = false)]
async fn an_erased_message_leaves_nothing_behind(pool: PgPool) {
    let (_, _home, device) = setup(&pool).await;
    let answered = Answered::new(&device).await;
    let chat = &answered.chat;
    let image = format!("/v1/chats/{}/blobs/{}", chat.id, Uuid::now_v7());
    assert_eq!(device.send("PUT", &image, b"image").await.status, 204);
    let (run, summary, start) = answered.compaction("quick");
    device.run(run, &start).await;
    let stored = async || device.get("/v1/vault").await.json().await["stored_bytes"].as_i64();
    let before = stored().await.unwrap();

    // The device has not seen the summary.
    let now = device.inventory_of(chat.id).await;
    let state = now["state"].as_i64().unwrap();
    let refused = erase(&device, chat, &erasure(&answered, state - 1)).await;
    let refused = refused.json().await;
    assert_eq!(refused["error"]["kind"], "conflict");
    assert_eq!(refused["chat"], now);
    let mut wanted = erasure(&answered, state);
    // A message is not removed as a summary, nor a summary kept as a message.
    let mut mistaken = wanted.clone();
    mistaken["compactions"] = json!([answered.reply]);
    assert_eq!(
        erase(&device, chat, &mistaken).await.kind().await,
        "invalidRequest"
    );
    let mut mistaken = wanted.clone();
    mistaken["messages"][0]["id"] = json!(summary);
    assert_eq!(
        erase(&device, chat, &mistaken).await.kind().await,
        "invalidRequest"
    );
    // All or nothing: one message was changed meanwhile.
    wanted["compactions"] = json!([summary, Uuid::now_v7()]);
    wanted["blobs"] = json!([image.rsplit('/').next(), Uuid::now_v7()]);
    let mut stale = wanted.clone();
    let mut second = stale["messages"][0].clone();
    second["id"] = json!(answered.reply);
    stale["messages"].as_array_mut().unwrap().push(second);
    let refused = erase(&device, chat, &stale).await.json().await;
    assert_eq!(refused["current"]["id"], json!(answered.reply));
    assert_eq!(chat.stored(&device, answered.question).await["revision"], 1);
    assert_eq!(device.get(&image).await.status, 200);

    let seen = cursor(&device).await;
    // A second time, as after an answer that was lost, changes nothing more.
    for _ in 0..2 {
        assert_eq!(erase(&device, chat, &wanted).await.status, 204);
    }
    // A device that follows only the list of chats learns of it.
    let news = format!("/v1/changes?after={seen}&summaries=true");
    let news = device.get(&news).await.json().await;
    assert_eq!(news["chats"][0]["id"], json!(chat.id));
    assert_eq!(
        chat.read(&device, answered.question).await,
        json!({ "erased": true })
    );
    assert_eq!(device.get(&image).await.status, 404);
    let marker = chat.stored(&device, summary).await;
    assert_eq!(marker["deleted"], true);
    assert_eq!(
        (marker.get("revision"), marker.get("ciphertext")),
        (None, None)
    );
    days_later(&pool, 8).await;
    assert_eq!(stored().await.unwrap(), before - 4096, "the image");
    let events = device.follow(run, 0).await.events().await;
    assert_eq!(
        (events.len(), &events[0]["event"]["type"]),
        (1, &json!("end"))
    );
    // The reply was not erased, and its run can still be read.
    assert!(device.follow(answered.run, 0).await.events().await.len() > 1);

    // The id of the summary is never used again, and an old copy of the chat gives
    // no new one.
    let write = json!({ "revision": 1, "ciphertext": chat.seal(summary, 1, &json!({})) });
    let path = format!("/v1/chats/{}/records/{summary}", chat.id);
    let refused = device.put(&path, &write).await.json().await;
    assert_eq!(refused["current"]["deleted"], true);
    let (run, _, mut start) = answered.compaction("quick");
    let path = format!("/v1/runs/{run}");
    assert_eq!(device.put(&path, &start).await.kind().await, "conflict");
    start["store"]["read_to"] = cursor(&device).await.into();
    assert_eq!(device.put(&path, &start).await.status, 201);
}

#[sqlx::test(migrations = false)]
async fn erasing_stops_a_summary_in_progress_on_another_instance(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let elsewhere = Instance::start(&upstream, &pool).await;
    let other = device.at(elsewhere.address).await;
    let answered = Answered::new(&device).await;
    let (run, summary, start) = answered.compaction("endless");
    device.put_run(run, &start).await;
    let mut follower = device.follow(run, 0).await;
    follower.event().await.unwrap();

    // The run of the erased reply is still in memory too.
    let mut wanted = erasure(&answered, device.state_of(answered.chat.id).await);
    let revision = answered.chat.stored(&device, answered.reply).await["revision"].as_i64();
    let revision = revision.unwrap() + 1;
    let shell = answered.chat.seal(answered.reply, revision, &json!({}));
    let reply = json!({ "id": answered.reply, "revision": revision, "ciphertext": shell });
    wanted["messages"].as_array_mut().unwrap().push(reply);
    // The summary may be saved in between.
    while erase(&other, &answered.chat, &wanted).await.status == 409 {
        wanted["state"] = device.state_of(answered.chat.id).await.into();
    }

    for run in [run, answered.run] {
        let events = device.follow(run, 0).await.events().await;
        assert_eq!(events.len(), 1, "{events:?}");
        assert_eq!(events[0]["event"]["type"], "end");
    }
    let rest = tokio::time::timeout(PATIENCE, follower.events());
    let last = rest.await.expect("the follower ends").pop().unwrap();
    assert_eq!(last["event"]["type"], "end");
    until_stopped(&upstream).await;
    assert_eq!(
        device.get(&format!("/v1/runs/{run}")).await.json().await["state"],
        "stopped"
    );
    assert_eq!(
        answered.chat.stored(&device, summary).await["deleted"],
        true
    );
}

#[sqlx::test(migrations = false)]
async fn a_message_in_progress_is_not_erased(pool: PgPool) {
    let (_, _home, device) = setup(&pool).await;
    let answered = Answered::new(&device).await;
    let (run, reply, mut start) = answered.chat.first_run("endless", "And then?");
    start["store"]["new_chat"] = Value::Null;
    device.put_run(run, &start).await;
    let mut wanted = erasure(&answered, device.state_of(answered.chat.id).await);
    wanted["messages"][0]["id"] = json!(reply);
    assert_eq!(
        erase(&device, &answered.chat, &wanted).await.kind().await,
        "busy"
    );
    wanted["messages"] = json!([]);
    assert_eq!(
        erase(&device, &answered.chat, &wanted).await.kind().await,
        "invalidRequest"
    );
}

#[sqlx::test(migrations = false)]
async fn nothing_of_a_deleted_chat_can_be_followed(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let elsewhere = Instance::start(&upstream, &pool).await;
    let other = device.at(elsewhere.address).await;
    for model in ["quick", "endless"] {
        let chat = ChatOnDevice::new(&device);
        let (run, _, start) = chat.first_run(model, "Hello");
        device.put_run(run, &start).await;
        if model == "quick" {
            device.ended(run).await;
        }
        let mut follower = device.follow(run, 0).await;
        let first = follower.event().await.unwrap();
        assert_ne!(first["event"]["type"], "end");
        // The reply may be saved in between.
        while other.delete_chat(chat.id).await.status != 204 {}
        // At once, whether or not the instance has heard of it.
        let events = device.follow(run, 0).await.events().await;
        assert_eq!(events.len(), 1, "{model}: {events:?}");
        assert_eq!(events[0]["event"]["type"], "end");
        // Who was reading is told that it is over.
        let rest = tokio::time::timeout(PATIENCE, follower.events());
        let last = rest.await.expect("the follower ends").pop().unwrap();
        assert_eq!(last["event"]["type"], "end");
    }
    until_stopped(&upstream).await;
    days_later(&pool, 8).await;
    let records: i64 = sqlx::query_scalar("select count(*) from records")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(records, 0);
}

#[sqlx::test(migrations = false)]
async fn deleting_a_vault_tells_every_instance(pool: PgPool) {
    let (_upstream, _home, device) = setup(&pool).await;
    let mut listener = PgListener::connect_with(&pool).await.unwrap();
    listener.listen("chat_vault_changed").await.unwrap();
    let deleted = device.delete("/v1/vault").await;
    assert_eq!(deleted.status, 204);
    let told = tokio::time::timeout(PATIENCE, listener.recv()).await;
    let told = told.expect("the instances are told").unwrap();
    assert_eq!(told.payload(), device.vault.to_string());
}

#[sqlx::test(migrations = false)]
async fn nothing_goes_that_the_user_was_not_shown(pool: PgPool) {
    let (_, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let (run, _, start) = chat.first_run("quick", "Hello");
    device.run(run, &start).await;
    let delete = async |state: i64| {
        let path = format!("/v1/chats/{}?state={state}", chat.id);
        device.delete(&path).await
    };
    // Who does not say what was shown deletes nothing.
    assert_eq!(
        device.delete(&chat.path()).await.kind().await,
        "invalidRequest"
    );
    // Something was written, an image was added or taken away, or it was taken out of the bin since.
    let bin = format!("{}/bin", chat.path());
    let blob = format!("{}/blobs/{}", chat.path(), Uuid::now_v7());
    let write = async || {
        let id = Uuid::now_v7();
        let record = json!({ "revision": 1, "ciphertext": chat.seal(id, 1, &json!({})) });
        let path = format!("{}/records/{id}", chat.path());
        assert_eq!(device.put(&path, &record).await.status, 200);
    };
    for since in ["message", "image", "no image", "out of the bin"] {
        if since == "out of the bin" {
            device.send("PUT", &bin, b"").await;
        }
        let shown = device.state_of(chat.id).await;
        match since {
            "message" => write().await,
            "image" => assert_eq!(device.send("PUT", &blob, b"image").await.status, 204),
            "no image" => assert_eq!(device.delete(&blob).await.status, 204),
            _ => assert_eq!(device.delete(&bin).await.status, 200),
        }
        let refused = delete(shown).await;
        assert_eq!(refused.status, 409, "{since}");
        let now = device.inventory_of(chat.id).await;
        assert_eq!(refused.json().await["chat"], now, "{since}");
        assert!(now["state"].as_i64().unwrap() > shown, "{since}");
    }
    // The database goes back to before something was written, and what is written then is another thing.
    let before = device.state_of(chat.id).await;
    write().await;
    let shown = device.state_of(chat.id).await;
    sqlx::query("update chats set seq = $1")
        .bind(before)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::raw_sql(include_str!("../../deploy/after-restore.sql"))
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(delete(shown).await.status, 409);
    write().await;
    assert!(device.state_of(chat.id).await > shown);
    assert_eq!(delete(shown).await.status, 409);
    // Once more, as after an answer that was lost: it is gone.
    let shown = device.state_of(chat.id).await;
    for _ in 0..2 {
        assert_eq!(delete(shown).await.status, 204);
    }
    assert_eq!(device.inventory_of(chat.id).await, Value::Null);
}

#[sqlx::test(migrations = false)]
async fn a_sum_tells_what_there_is(pool: PgPool) {
    let samples: Value =
        serde_json::from_str(include_str!("../../fixtures/inventory.json")).unwrap();
    for sample in samples.as_array().unwrap() {
        assert_eq!(sum_of(sample["records"].as_array().unwrap()), sample["sum"]);
    }

    let (_, _home, device) = setup(&pool).await;
    let answered = Answered::new(&device).await;
    let (run, _, start) = answered.compaction("quick");
    device.run(run, &start).await;
    let other = ChatOnDevice::made(&device).await;
    let head = json!({ "revision": 1, "ciphertext": other.seal(other.id, 1, &json!({})) });
    let path = format!("{}/records/{}", other.path(), other.id);
    assert_eq!(device.put(&path, &head).await.status, 200);

    let chat = answered.chat.id;
    let read = device.changes(&format!("chat={chat}")).await;
    let sum = sum_of(read["records"].as_array().unwrap());
    assert_eq!(read["inventory"]["sum"], sum);
    assert_eq!(read["inventory"], device.inventory_of(chat).await);
    // Also when there is nothing new, and not while there is more to read.
    let cursor = &read["cursor"];
    let later = device
        .get(&format!("/v1/changes?chat={chat}&after={cursor}"))
        .await;
    assert_eq!(later.json().await["inventory"]["sum"], sum);
    // That of the list is over the chats and their numbers.
    let list = device.changes("summaries=true").await;
    let mut lines: Vec<String> = list["chats"]
        .as_array()
        .unwrap()
        .iter()
        .map(|chat| {
            let described = chat["id"] == json!(other.id);
            let id = chat["id"].as_str().unwrap();
            format!("{id} {} {}\n", chat["seq"], i32::from(described))
        })
        .collect();
    lines.sort();
    let sum = hex::encode(Sha256::digest(lines.concat()));
    assert_eq!(list["sum"], sum);
    assert_eq!(device.changes("").await["sum"], list["sum"]);
    // What was erased leaves the sum, a summary too.
    let mut wanted = erasure(&answered, device.state_of(chat).await);
    wanted["compactions"] = json!([start["store"]["reply"]["record_id"]]);
    assert_eq!(erase(&device, &answered.chat, &wanted).await.status, 204);
    let read = device.changes(&format!("chat={chat}")).await;
    let records = read["records"].as_array().unwrap().iter();
    let left: Vec<&Value> = records
        .filter(|record| record["ciphertext"] != Value::Null)
        .collect();
    assert!(left.len() + 1 == read["records"].as_array().unwrap().len());
    assert_eq!(read["inventory"]["sum"], sum_of(left));
}

#[sqlx::test(migrations = false)]
async fn what_was_deleted_erased_or_replaced_comes_back_for_seven_days(pool: PgPool) {
    let (_, _home, device) = setup(&pool).await;
    let answered = Answered::new(&device).await;
    let chat = &answered.chat;
    let image = Uuid::now_v7();
    let image_path = format!("{}/blobs/{image}", chat.path());
    assert_eq!(
        device.send("PUT", &image_path, b"an image").await.status,
        204
    );
    let removed = async || device.get("/v1/removed").await.json().await;
    let back = async |body: Value| device.post_json("/v1/removed", &body).await.status;
    assert_eq!(
        removed().await,
        json!({ "chats": [], "records": [], "more": false, "evicted": false })
    );

    // An erased question with its image, and a reply that is asked for once more in its place.
    let question = chat.stored(&device, answered.question).await;
    let reply = chat.stored(&device, answered.reply).await;
    let mut wanted = erasure(&answered, device.state_of(chat.id).await);
    wanted["blobs"] = json!([image]);
    assert_eq!(erase(&device, chat, &wanted).await.status, 204);
    let (run, _, mut start) = chat.first_run("quick", "Hello");
    start["store"]["new_chat"] = Value::Null;
    start["store"]["records"] = json!([]);
    start["store"]["reply"]["record_id"] = json!(answered.reply);
    start["store"]["reply"]["base_revision"] = reply["revision"].clone();
    assert_eq!(device.run(run, &start).await["state"], "done");
    let found = removed().await;
    let old: Vec<[&Value; 3]> = found["records"]
        .as_array()
        .unwrap()
        .iter()
        .map(|one| [&one["id"], &one["revision"], &one["ciphertext"]])
        .collect();
    let of = |record: &Value| {
        [
            record["id"].clone(),
            record["revision"].clone(),
            record["ciphertext"].clone(),
        ]
    };
    assert_eq!(
        old,
        [of(&reply).each_ref(), of(&question).each_ref()],
        "the latest first, and no save in between"
    );
    // The image first, and then the message as its next revision.
    assert_eq!(device.get(&image_path).await.status, 404);
    assert_eq!(
        back(json!({ "chat": chat.id, "blobs": [image] })).await,
        204
    );
    assert_eq!(
        device.get(&image_path).await.bytes().await,
        b"an image".to_vec()
    );

    // A chat that was in the bin, with a link, and a reply under way.
    let (run, _, mut start) = chat.first_run("endless", "And then?");
    start["store"]["new_chat"] = Value::Null;
    device.put_run(run, &start).await;
    let all = device.changes(&format!("chat={}", chat.id)).await;
    // The reply may be saved in between.
    while device.delete_chat(chat.id).await.status != 204 {}
    let stored = json!([device.get(&format!("/v1/runs/{run}")).await.json().await["state"]]);
    assert_eq!(stored, json!(["stopped"]));
    let seen = device.changes("summaries=true").await;
    let found = removed().await;
    assert_eq!(found["records"], json!([]), "those of a chat that is there");
    assert_eq!(found["chats"][0]["id"], json!(chat.id));
    assert_eq!(
        found["chats"][0]["wrapped_key"],
        all["chats"][0]["wrapped_key"]
    );
    for _ in 0..2 {
        assert_eq!(back(json!({ "chat": chat.id })).await, 204);
    }
    // Another device that only asks for what is new gets all of it.
    let news = format!("/v1/changes?after={}&chat={}", seen["cursor"], chat.id);
    let news = device.get(&news).await.json().await;
    let all_ids = |changes: &Value| -> std::collections::BTreeSet<String> {
        let records = changes["records"].as_array().unwrap().iter();
        records.map(|one| one["id"].to_string()).collect()
    };
    assert_eq!(all_ids(&news), all_ids(&all));
    assert_eq!(
        news["inventory"]["sum"],
        sum_of(news["records"].as_array().unwrap())
    );
    assert_eq!(removed().await["records"].as_array().unwrap().len(), 2);
    assert_eq!(
        device.get(&image_path).await.bytes().await,
        b"an image".to_vec()
    );

    // And no longer.
    while device.delete_chat(chat.id).await.status != 204 {}
    days_later(&pool, 6).await;
    assert_eq!(removed().await["chats"][0]["id"], json!(chat.id));
    days_later(&pool, 1).await;
    assert_eq!(removed().await["chats"], json!([]));
    assert_eq!(back(json!({ "chat": chat.id })).await, 404);
    let left: i64 = sqlx::query_scalar(
        "select (select count(*) from records) + (select count(*) from blobs) + (select count(*) from old_records)",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(left, 0);
}

#[sqlx::test(migrations = false)]
async fn a_deleted_vault_is_final(pool: PgPool) {
    let (_, _home, device) = setup(&pool).await;
    let chats = [ChatOnDevice::new(&device), ChatOnDevice::new(&device)];
    for chat in &chats {
        let (run, _, start) = chat.first_run("quick", "Hello");
        device.run(run, &start).await;
    }
    while device.delete_chat(chats[0].id).await.status != 204 {}
    assert_eq!(device.delete("/v1/vault").await.status, 204);
    assert_eq!(device.get("/v1/removed").await.status, 410);
    for chat in &chats {
        let back = json!({ "chat": chat.id });
        assert_eq!(device.post_json("/v1/removed", &back).await.status, 410);
    }
    let keys: i64 = sqlx::query_scalar(
        "select (select count(*) from key_wraps) + (select count(*) from chats where wrapped_key is not null)",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(keys, 0);
}

#[sqlx::test(migrations = false)]
async fn a_late_document_write_cannot_replace_its_deletion(pool: PgPool) {
    let (_, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    assert_eq!(device.put(&chat.path(), &chat.created()).await.status, 204);
    let id = Uuid::now_v7();
    let path = format!("{}/records/{id}", chat.path());
    let write = |revision, value: &Value| {
        let record = json!({ "version": 1, "value": value });
        json!({ "revision": revision, "ciphertext": chat.seal(id, revision, &record) })
    };
    let mut document = json!({
        "role": "document", "id": id, "from": Uuid::now_v7(),
        "session": Uuid::now_v7(), "text": "First"
    });
    assert_eq!(device.put(&path, &write(1, &document)).await.status, 200);
    let shell = json!({ "role": "document", "id": id, "erased": true });
    assert_eq!(device.put(&path, &write(2, &shell)).await.status, 200);
    document["text"] = "Later".into();
    let refused = device.put(&path, &write(2, &document)).await;
    assert_eq!(refused.status, 409);
    let current = &refused.json().await["current"];
    assert_eq!(current["revision"], 2);
    assert_eq!(chat.open(current).unwrap()["value"], shell);
    assert_eq!(chat.read(&device, id).await, shell);
}
