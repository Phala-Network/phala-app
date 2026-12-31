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

async fn kind_of(answer: Answer) -> String {
    let answer = answer.json().await;
    answer["error"]["kind"].as_str().unwrap().to_owned()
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
    let binned = binned.json().await;
    assert_eq!(hours_ahead(&binned["binned_until"]), 30 * 24);
    // Again changes nothing, and other devices learn of it.
    assert_eq!(device.send("PUT", &bin, b"").await.json().await, binned);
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
    assert_eq!(kind_of(device.put(&record, &write).await).await, "binned");
    let blob = format!("/v1/chats/{}/blobs/{}", chat.id, Uuid::now_v7());
    assert_eq!(
        kind_of(device.send("PUT", &blob, b"image").await).await,
        "binned"
    );
    let (next, _, start) = chat.first_run("quick", "Hello");
    let next = format!("/v1/runs/{next}");
    assert_eq!(kind_of(device.put(&next, &start).await).await, "binned");

    let restored = device.send("DELETE", &bin, b"").await;
    assert_eq!(restored.status, 200);
    assert_eq!(restored.json().await.get("binned_until"), None);
    assert_eq!(device.put(&record, &write).await.status, 204);

    // The settings stay, and what is gone does not come back.
    let settings = format!("/v1/chats/{}", device.vault);
    device.put(&settings, &chat.created()).await;
    let refused = device.send("PUT", &format!("{settings}/bin"), b"").await;
    assert_eq!(kind_of(refused).await, "invalidRequest");
    let path = format!("/v1/chats/{}", chat.id);
    assert_eq!(device.send("PUT", &bin, b"").await.status, 200);
    assert_eq!(device.send("DELETE", &path, b"").await.status, 204);
    assert_eq!(device.send("DELETE", &bin, b"").await.status, 404);
    assert_eq!(device.send("PUT", &bin, b"").await.status, 404);
}

#[sqlx::test(migrations = false)]
async fn a_chat_has_a_date_at_least_a_day_ahead(pool: PgPool) {
    let (_, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let (run, _, mut start) = chat.first_run("quick", "Hello");
    start["store"]["delete_at"] = in_hours(100).into();
    device.put_run(run, &start).await;
    device.ended(run).await;
    let date = async || chat_of(&device, chat.id).await["delete_at"].clone();
    assert_eq!(hours_ahead(&date().await), 100);
    // A run that names no date leaves it.
    let (run, _, start) = chat.first_run("quick", "Hello");
    assert_eq!(device.put_run(run, &start).await.status, 201);
    device.ended(run).await;
    assert_eq!(hours_ahead(&date().await), 100);

    let other = ChatOnDevice::new(&device);
    device
        .put(&format!("/v1/chats/{}", other.id), &other.created())
        .await;
    let set = async |dates: Value| {
        let body = json!({ "chats": dates }).to_string();
        device
            .send("POST", "/v1/chats/delete-at", body.as_bytes())
            .await
    };
    let dates = json!([
        { "id": chat.id, "delete_at": null },
        { "id": Uuid::now_v7(), "delete_at": in_hours(50) },
        { "id": other.id, "delete_at": in_hours(-50) },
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

    let settings = json!([{ "id": device.vault, "delete_at": in_hours(50) }]);
    assert_eq!(kind_of(set(settings).await).await, "invalidRequest");
    let many = vec![json!({ "id": Uuid::nil(), "delete_at": null }); 1001];
    assert_eq!(kind_of(set(many.into()).await).await, "tooLarge");
}

/// An erasure of the question of a chat, with a form of it that holds nothing.
fn erasure(answered: &Answered, read_to: i64) -> Value {
    let shell = json!({ "version": 1, "value": { "erased": true } });
    let id = answered.question;
    json!({
        "read_to": read_to,
        "messages": [{ "id": id, "revision": 2, "ciphertext": answered.chat.seal(id, 2, &shell) }],
    })
}

async fn erase(device: &Device, chat: &ChatOnDevice, erasure: &Value) -> Answer {
    let path = format!("/v1/chats/{}/erase", chat.id);
    device
        .send("POST", &path, erasure.to_string().as_bytes())
        .await
}

#[sqlx::test(migrations = false)]
async fn an_erased_message_leaves_nothing_behind(pool: PgPool) {
    let (_, _home, device) = setup(&pool).await;
    let answered = Answered::new(&device).await;
    let chat = &answered.chat;
    let image = format!("/v1/chats/{}/blobs/{}", chat.id, Uuid::now_v7());
    assert_eq!(device.send("PUT", &image, b"image").await.status, 204);
    let (run, summary, start) = answered.compaction("quick");
    device.put_run(run, &start).await;
    device.ended(run).await;
    let stored = async || device.get("/v1/vault").await.json().await["stored_bytes"].as_i64();
    let before = stored().await.unwrap();

    // The device has not seen the summary, and then not named it.
    let mut wanted = erasure(&answered, answered.read_to);
    let refused = erase(&device, chat, &wanted).await.json().await;
    assert_eq!(refused["error"]["kind"], "conflict");
    assert_eq!(refused.get("current"), None);
    wanted["read_to"] = cursor(&device).await.into();
    // A message is not removed as a summary, nor a summary kept as a message.
    let mut mistaken = wanted.clone();
    mistaken["compactions"] = json!([answered.reply]);
    assert_eq!(
        kind_of(erase(&device, chat, &mistaken).await).await,
        "invalidRequest"
    );
    let mut mistaken = wanted.clone();
    mistaken["messages"][0]["id"] = json!(summary);
    assert_eq!(
        kind_of(erase(&device, chat, &mistaken).await).await,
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
    assert_eq!(erase(&device, chat, &wanted).await.status, 204);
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
    assert_eq!(kind_of(device.put(&path, &start).await).await, "conflict");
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
    let mut wanted = erasure(&answered, answered.read_to);
    let revision = answered.chat.stored(&device, answered.reply).await["revision"].as_i64();
    let revision = revision.unwrap() + 1;
    let shell = answered.chat.seal(answered.reply, revision, &json!({}));
    let reply = json!({ "id": answered.reply, "revision": revision, "ciphertext": shell });
    wanted["messages"].as_array_mut().unwrap().push(reply);
    assert_eq!(erase(&other, &answered.chat, &wanted).await.status, 204);

    for run in [run, answered.run] {
        let events = device.follow(run, 0).await.events().await;
        assert_eq!(events.len(), 1, "{events:?}");
        assert_eq!(events[0]["event"]["type"], "end");
    }
    let rest = tokio::time::timeout(PATIENCE, follower.events());
    let last = rest.await.expect("the follower ends").pop().unwrap();
    assert_eq!(last["event"]["type"], "end");
    until("the model stops", || {
        upstream.calls.lock().unwrap().abandoned == 1
    })
    .await;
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
    let mut wanted = erasure(&answered, 0);
    wanted["messages"][0]["id"] = json!(reply);
    assert_eq!(
        kind_of(erase(&device, &answered.chat, &wanted).await).await,
        "busy"
    );
    wanted["messages"] = json!([]);
    assert_eq!(
        kind_of(erase(&device, &answered.chat, &wanted).await).await,
        "invalidRequest"
    );
}

#[sqlx::test(migrations = false)]
async fn deleting_a_chat_stops_its_run_on_another_instance(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let elsewhere = Instance::start(&upstream, &pool).await;
    let other = device.at(elsewhere.address).await;
    let chat = ChatOnDevice::new(&device);
    let (run, _, start) = chat.first_run("endless", "Hello");
    device.put_run(run, &start).await;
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
        device.put_run(run, &start).await;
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
        let rest = tokio::time::timeout(PATIENCE, follower.events());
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
    let told = tokio::time::timeout(PATIENCE, listener.recv()).await;
    let told = told.expect("the instances are told").unwrap();
    // Others can listen too. They do not learn whose vault it is.
    assert!(!told.payload().contains(&device.vault.to_string()));
}
