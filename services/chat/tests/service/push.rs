//! Devices that are told of a reply while Phala is open on none of them.

use axum::http::HeaderMap;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chat_service::{PushConfig, PushServices};

use crate::*;

const LATER: Duration = Duration::from_millis(2500);

async fn instance(upstream: &Upstream, pool: &PgPool) -> Instance {
    let push = PushConfig {
        key: URL_SAFE_NO_PAD.encode([7; 32]).into(),
        contact: "mailto:push@example.com".into(),
        services: PushServices::StandIn(format!("http://{}", upstream.address)),
    };
    Instance::start_with(upstream, pool, move |config| config.push = Some(push)).await
}

async fn setup_push(pool: &PgPool) -> (Upstream, Instance, Device) {
    let upstream = upstream().await;
    let home = instance(&upstream, pool).await;
    let device = Device::new(home.address, "redpill", "sk-alice").await;
    device.make_vault().await;
    (upstream, home, device)
}

/// Asks for changes as a page does that is in front of its user.
async fn look(device: &Device) {
    let now = SystemTime::now();
    let mut look = device.message("GET", "/v1/changes?after=0", b"", now);
    look.put_header("in-front", "?1");
    let (sealed, request) = device.seal_message(&look).await;
    let answer = Device::open(device.post(sealed).await, &request).await;
    assert_eq!(answer.status, 200);
}

/// Lets the push service reach a device of this name.
async fn register(upstream: &Upstream, device: &Device, name: &str) -> String {
    let path = format!("/v1/push/{}", Uuid::now_v7());
    let address = format!("http://{}/push/{name}", upstream.address);
    let body = json!({ "web": { "address": address } });
    assert_eq!(device.put(&path, &body).await.status, 204, "{name}");
    path
}

fn told(upstream: &Upstream) -> Vec<(String, HeaderMap, usize)> {
    std::mem::take(&mut upstream.calls.lock().unwrap().pushes)
}

fn names(told: &[(String, HeaderMap, usize)]) -> Vec<&str> {
    let mut names: Vec<_> = told.iter().map(|(name, ..)| name.as_str()).collect();
    names.sort_unstable();
    names
}

/// Waits for the end of a run without asking the service, as if every device were gone.
async fn ends(pool: &PgPool, run: Uuid) {
    let state = "select state from runs where id = $1";
    while sqlx::query_scalar::<_, String>(state)
        .bind(run)
        .fetch_one(pool)
        .await
        .unwrap()
        == "running"
    {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[sqlx::test(migrations = false)]
async fn closed_devices_are_told_of_a_reply_with_an_empty_message(pool: PgPool) {
    let (upstream, _home, device) = setup_push(&pool).await;
    let features = device.get("/v1/features").await.json().await;
    let key = features["push"]["web"]["key"].as_str().unwrap();
    assert_eq!(URL_SAFE_NO_PAD.decode(key).unwrap().len(), 65);
    for name in ["phone", "laptop", "gone", "down"] {
        register(&upstream, &device, name).await;
    }
    let other = Device::new(&device.instance, "redpill", "sk-bob").await;
    other.make_vault().await;
    register(&upstream, &other, "stranger").await;

    let chat = ChatOnDevice::new(&device);
    let (run, _, start) = chat.first_run("slow", "PLANTED words");
    assert_eq!(device.put_run(run, &start).await.status, 201);
    // It follows, and then its connection is gone without a word.
    drop(device.follow(run, 0).await);
    ends(&pool, run).await;
    // A page that nobody looks at asks for changes too.
    device.changes("after=0").await;
    tokio::time::sleep(LATER).await;
    let all = told(&upstream);
    assert_eq!(names(&all), ["down", "gone", "laptop", "phone"]);
    for (_, headers, length) in &all {
        assert_eq!(*length, 0);
        let sent = |name: &str| headers[name].to_str().unwrap();
        assert!(sent("authorization").starts_with("vapid t="));
        assert!(sent("authorization").ends_with(key));
        assert_eq!(sent("ttl"), "300");
        assert_eq!(sent("topic"), "ready");
        // Nothing says whose it is, or of what.
        let all = format!("{headers:?}");
        for id in [run, chat.id, device.vault] {
            assert!(!all.contains(&id.to_string()), "{all}");
        }
        assert!(!all.contains("alice") && !all.contains("PLANTED"), "{all}");
    }

    // What the push service does not know any more is forgotten, and a fault forgets nothing.
    let (run, _, start) = ChatOnDevice::new(&device).first_run("quick", "Hello");
    assert_eq!(device.put_run(run, &start).await.status, 201);
    ends(&pool, run).await;
    tokio::time::sleep(LATER).await;
    assert_eq!(names(&told(&upstream)), ["down", "laptop", "phone"]);
}

#[sqlx::test(migrations = false)]
async fn nobody_is_told_where_phala_is_open_or_no_reply_is_ready(pool: PgPool) {
    let (upstream, _home, device) = setup_push(&pool).await;
    let phone = register(&upstream, &device, "phone").await;
    // A device in front hears of the end and asks again.
    let (run, _, start) = ChatOnDevice::new(&device).first_run("quick", "Hello");
    assert_eq!(device.put_run(run, &start).await.status, 201);
    ends(&pool, run).await;
    look(&device).await;
    tokio::time::sleep(LATER).await;
    // A temporary chat, a reply that failed and one that was stopped.
    let (temporary, status, _) = crate::start(&device, "quick").await;
    assert_eq!(status, 201);
    let (failed, _, start) = ChatOnDevice::new(&device).first_run("broken", "Hello");
    assert_eq!(device.put_run(failed, &start).await.status, 201);
    let (stopped, _, start) = ChatOnDevice::new(&device).first_run("endless", "Hello");
    assert_eq!(device.put_run(stopped, &start).await.status, 201);
    assert_eq!(device.cancel(stopped).await.status, 200);
    for run in [temporary, failed, stopped] {
        ends(&pool, run).await;
    }
    tokio::time::sleep(LATER).await;
    assert_eq!(names(&told(&upstream)), [""; 0]);

    // A device that was signed out.
    assert_eq!(device.delete(&phone).await.status, 204);
    let (run, _, start) = ChatOnDevice::new(&device).first_run("quick", "Hello");
    assert_eq!(device.put_run(run, &start).await.status, 201);
    ends(&pool, run).await;
    tokio::time::sleep(LATER).await;
    assert_eq!(names(&told(&upstream)), [""; 0]);
}

#[sqlx::test(migrations = false)]
async fn addresses_are_taken_only_of_push_services_and_where_it_is_offered(pool: PgPool) {
    let (upstream, _home, device) = setup_push(&pool).await;
    let path = format!("/v1/push/{}", Uuid::now_v7());
    for body in [
        json!({ "web": { "address": "http://127.0.0.1:1/push/phone" } }),
        json!({ "web": { "address": "https://example.com/" } }),
        json!({ "web": { "address": "no address" } }),
        json!({ "apple": { "address": "00" } }),
        json!({}),
    ] {
        let answer = device.put(&path, &body).await;
        assert_eq!(
            (answer.status, answer.kind().await),
            (400, json!("invalidRequest")),
            "{body}"
        );
    }
    // Without the vault's secret nobody adds a device.
    let address = format!("http://{}/push/thief", upstream.address);
    let body = json!({ "web": { "address": address } });
    assert_ne!(thief_of(&device).put(&path, &body).await.status, 204);

    let without = Instance::start(&upstream, &pool).await;
    let device = device.at(without.address).await;
    assert_eq!(
        device.get("/v1/features").await.json().await["push"],
        Value::Null
    );
    assert_eq!(device.put(&path, &body).await.status, 404);
    assert_eq!(device.delete(&path).await.status, 204);
}

#[sqlx::test(migrations = false)]
async fn a_look_counts_on_every_instance_and_only_once_the_reply_is_there(pool: PgPool) {
    let (upstream, _home, device) = setup_push(&pool).await;
    register(&upstream, &device, "phone").await;
    let elsewhere = instance(&upstream, &pool).await;
    let laptop = device.at(elsewhere.address).await;

    // The run is on one instance, and the page in front asks the other.
    let (run, _, start) = ChatOnDevice::new(&device).first_run("quick", "Hello");
    assert_eq!(device.put_run(run, &start).await.status, 201);
    ends(&pool, run).await;
    look(&laptop).await;
    tokio::time::sleep(LATER).await;
    assert_eq!(names(&told(&upstream)), [""; 0]);

    // Who looked before the end, and left, has not seen it.
    let (run, _, start) = ChatOnDevice::new(&device).first_run("slow", "Hello");
    assert_eq!(device.put_run(run, &start).await.status, 201);
    look(&device).await;
    look(&laptop).await;
    ends(&pool, run).await;
    tokio::time::sleep(LATER).await;
    assert_eq!(names(&told(&upstream)), ["phone"]);
}

#[sqlx::test(migrations = false)]
async fn an_address_belongs_to_one_vault_and_its_key(pool: PgPool) {
    let (upstream, _home, alice) = setup_push(&pool).await;
    let bob = Device::new(&alice.instance, "redpill", "sk-bob").await;
    bob.make_vault().await;
    let reply = async |device: &Device| {
        let (run, _, start) = ChatOnDevice::new(device).first_run("quick", "Hello");
        assert_eq!(device.put_run(run, &start).await.status, 201);
        ends(&pool, run).await;
        tokio::time::sleep(LATER).await;
    };
    // The same browser, now with another account.
    register(&upstream, &alice, "shared").await;
    register(&upstream, &bob, "shared").await;
    reply(&alice).await;
    assert_eq!(names(&told(&upstream)), [""; 0]);
    reply(&bob).await;
    assert_eq!(names(&told(&upstream)), ["shared"]);

    // An instance from before this replaces a key or deletes a vault, and knows of no
    // addresses. One that was not said for 90 days is over too, before the upkeep comes.
    for change in [
        "update vaults set key_version = key_version + 1",
        "update vaults set key_version = key_version - 1, deleted_at = now()",
        "update vaults set deleted_at = null",
        "update push_addresses set renewed_on = (now() at time zone 'utc')::date - 90",
    ] {
        sqlx::query(change).execute(&pool).await.unwrap();
        let left: i64 = sqlx::query_scalar(
            "select count(*) from push_addresses join vaults on vaults.id = vault_id
             where deleted_at is null and push_addresses.key_version = vaults.key_version
               and renewed_on > (now() at time zone 'utc')::date - 90",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(left, i64::from(change.ends_with("null")), "{change}");
    }
    reply(&bob).await;
    assert_eq!(names(&told(&upstream)), [""; 0]);
}

#[sqlx::test(migrations = false)]
async fn a_look_at_one_reply_does_not_hide_another_that_is_still_being_saved(pool: PgPool) {
    let (upstream, _home, device) = setup_push(&pool).await;
    register(&upstream, &device, "phone").await;
    let begin = async || {
        let (run, _, start) = ChatOnDevice::new(&device).first_run("quick", "Hello");
        assert_eq!(device.put_run(run, &start).await.status, 201);
        run
    };
    ends(&pool, begin().await).await;
    tokio::time::sleep(LATER).await;
    assert_eq!(names(&told(&upstream)), ["phone"]);
    // The next one takes its time to be saved.
    sqlx::raw_sql(
        "create function take_time() returns trigger language plpgsql
           as $$ begin perform pg_sleep(2); return new; end $$;
         create trigger slow before update on runs for each row
           when (new.state = 'done') execute function take_time();",
    )
    .execute(&pool)
    .await
    .unwrap();
    let later = begin().await;
    tokio::time::sleep(Duration::from_millis(900)).await;
    look(&device).await;
    ends(&pool, later).await;
    tokio::time::sleep(LATER).await;
    assert_eq!(names(&told(&upstream)), ["phone"]);
}

#[sqlx::test(migrations = false)]
async fn an_address_that_an_instance_does_not_know_is_left_to_those_that_do(pool: PgPool) {
    let (upstream, _home, device) = setup_push(&pool).await;
    register(&upstream, &device, "phone").await;
    // As a later release may take it, which runs beside this one during an update.
    sqlx::query("update push_addresses set address = 'https://push.example.com/later'")
        .execute(&pool)
        .await
        .unwrap();
    let (run, _, start) = ChatOnDevice::new(&device).first_run("quick", "Hello");
    assert_eq!(device.put_run(run, &start).await.status, 201);
    ends(&pool, run).await;
    tokio::time::sleep(LATER).await;
    assert_eq!(names(&told(&upstream)), [""; 0]);
    let left: i64 = sqlx::query_scalar("select count(*) from push_addresses")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(left, 1);
}
