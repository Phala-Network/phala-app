//! Copies of chats that anybody with their link may read.

use std::time::Instant;

use crate::*;

const MIB: usize = 1024 * 1024;

pub fn in_days(days: i64) -> String {
    let format = &time::format_description::well_known::Rfc3339;
    let time = time::OffsetDateTime::now_utc() + time::Duration::days(days);
    time.format(format).unwrap()
}

pub fn path(share: Uuid, chat: Uuid, expires_at: &str) -> String {
    let link = hex::encode([5; 73]);
    format!("/v1/shares/{share}?chat={chat}&sealed_link={link}&expires_at={expires_at}&read_to=0")
}

/// Makes a link to this copy, for a week. The status and the kind of a refusal.
async fn share(device: &Device, share: Uuid, chat: Uuid, copy: &[u8]) -> (u16, Value) {
    let made = device
        .send("PUT", &path(share, chat, &in_days(7)), copy)
        .await;
    let status = made.status;
    let kind = match status {
        204 => Value::Null,
        _ => made.json().await["error"]["kind"].clone(),
    };
    (status, kind)
}

async fn a_chat(device: &Device) -> ChatOnDevice {
    let chat = ChatOnDevice::new(device);
    let made = device
        .put(&format!("/v1/chats/{}", chat.id), &chat.created())
        .await;
    assert_eq!(made.status, 204);
    chat
}

/// Somebody with a link and a browser, and nothing else.
async fn open(instance: &str, share: impl ToString) -> reqwest::Response {
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let address = format!("{instance}/v1/shares/{}/content", share.to_string());
    let request = client.get(address).header("origin", SHARE_PAGE);
    request.send().await.unwrap()
}

async fn listed(device: &Device) -> Vec<Value> {
    let mut answer = device.get("/v1/shares").await.json().await;
    std::mem::take(answer["shares"].as_array_mut().unwrap())
}

#[sqlx::test(migrations = false)]
async fn a_stranger_reads_a_copy_until_its_link_ends(pool: PgPool) {
    let logged = logged();
    let (_, _home, device) = setup(&pool).await;
    let chat = a_chat(&device).await;
    let features = device.get("/v1/features").await.json().await;
    assert_eq!(features["shares"]["page"], SHARE_PAGE);
    let copy = b"a sealed copy".repeat(20_000);
    let id = Uuid::new_v4();
    let stored = async || {
        let vault = device.get("/v1/vault").await.json().await;
        vault["stored_bytes"].as_u64().unwrap() as usize
    };
    let before = stored().await;
    // A second time, as after an answer that was lost, makes no other.
    let made = path(id, chat.id, &in_days(7));
    for _ in 0..2 {
        assert_eq!(device.send("PUT", &made, &copy).await.status, 204);
    }
    let seen = open(&device.instance, id).await;
    assert_eq!(seen.status(), 200);
    let headers = seen.headers().clone();
    for (name, value) in [
        ("access-control-allow-origin", SHARE_PAGE),
        ("cache-control", "no-store"),
        ("x-robots-tag", "noindex"),
        ("x-content-type-options", "nosniff"),
    ] {
        assert_eq!(headers[name], value);
    }
    assert!(seen.bytes().await.unwrap() == copy);
    let links = listed(&device).await;
    assert_eq!(links.len(), 1);
    assert_eq!(links[0]["id"], id.to_string());
    assert_eq!(links[0]["chat_id"], chat.id.to_string());
    assert_eq!(links[0]["sealed_link"], hex::encode([5; 73]));
    assert_eq!(links[0]["bytes"], copy.len());
    assert_eq!(links[0]["removed"], false);

    // Whatever the reason, a stranger learns nothing of it.
    let refusal = async |id: String| {
        let refused = open(&device.instance, id).await;
        assert_eq!(refused.headers()["cache-control"], "no-store");
        (refused.status(), refused.text().await.unwrap())
    };
    let unknown = refusal(Uuid::new_v4().to_string()).await;
    assert_eq!(unknown.0, 404);
    assert_eq!(refusal("nonsense".into()).await, unknown);
    // Asking for the headers alone gets none of it, and counts as no opening.
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let address = format!("{}/v1/shares/{id}/content", device.instance);
    let head = client.head(address).header("origin", SHARE_PAGE);
    assert_eq!(head.send().await.unwrap().status(), 405);
    for over in ["expires_at", "removed_at"] {
        let set = |to: &str| format!("update shares set {over} = {to}");
        let was = if over == "expires_at" {
            "now() + interval '7 days'"
        } else {
            "null"
        };
        let change = sqlx::AssertSqlSafe(set("now() - interval '1 second'"));
        sqlx::query(change).execute(&pool).await.unwrap();
        assert_eq!(refusal(id.to_string()).await, unknown);
        // The owner is told if the operator took it away.
        let left = listed(&device).await;
        let removed = left.first().map(|link| link["removed"].clone());
        assert_eq!(removed, (over == "removed_at").then(|| json!(true)));
        let change = sqlx::AssertSqlSafe(set(was));
        sqlx::query(change).execute(&pool).await.unwrap();
        assert_eq!(open(&device.instance, id).await.status(), 200);
    }

    let end = format!("/v1/shares/{id}");
    // Only the owner ends it, and it counts as stored until then.
    let other = Device::new(&device.instance, "redpill", "sk-bob").await;
    other.make_vault().await;
    assert_eq!(other.send("DELETE", &end, b"").await.status, 204);
    assert!(listed(&other).await.is_empty());
    assert_eq!(open(&device.instance, id).await.status(), 200);
    assert_eq!(stored().await, before + copy.len());
    for _ in 0..2 {
        assert_eq!(device.send("DELETE", &end, b"").await.status, 204);
    }
    assert_eq!(refusal(id.to_string()).await, unknown);
    assert_eq!(stored().await, before);
    let left: i64 = sqlx::query_scalar("select count(*) from shares")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(left, 0);

    let logs = String::from_utf8(logged.0.lock().unwrap().clone()).unwrap();
    let lines: Vec<_> = logs
        .lines()
        .filter(|line| line.contains("chat_service"))
        .collect();
    let route = "/v1/shares/{share}/content";
    assert!(lines.iter().any(|line| line.contains(route)));
    assert!(!lines.iter().any(|line| line.contains(&id.to_string())));
}

#[sqlx::test(migrations = false)]
async fn a_link_ends_with_what_it_was_made_of(pool: PgPool) {
    let (_, _home, device) = setup(&pool).await;
    let mut links = Vec::new();
    for _ in 0..5 {
        let chat = a_chat(&device).await;
        let id = Uuid::new_v4();
        assert_eq!(share(&device, id, chat.id, b"copy").await.0, 204);
        links.push((chat, id));
    }
    let works =
        async |of: &(ChatOnDevice, Uuid)| open(&device.instance, of.1).await.status() == 200;
    // The bin ends it for good.
    let bin = format!("/v1/chats/{}/bin", links[0].0.id);
    assert_eq!(device.send("PUT", &bin, b"").await.status, 200);
    assert!(!works(&links[0]).await);
    let late = share(&device, Uuid::new_v4(), links[0].0.id, b"copy").await;
    assert_eq!(late, (409, json!("binned")));
    assert_eq!(device.send("DELETE", &bin, b"").await.status, 200);
    assert!(!works(&links[0]).await);

    let chat = format!("/v1/chats/{}", links[1].0.id);
    assert_eq!(device.send("DELETE", &chat, b"").await.status, 204);
    assert!(!works(&links[1]).await);

    let message = Uuid::now_v7();
    let of = &links[2].0;
    let record = format!("/v1/chats/{}/records/{message}", of.id);
    let write = |revision: i64| json!({ "revision": revision, "ciphertext": of.seal(message, revision, &json!({})) });
    assert_eq!(device.put(&record, &write(1)).await.status, 204);
    assert!(works(&links[2]).await);
    let read_to = device.changes("").await["cursor"].clone();
    let mut shell = write(2);
    shell["id"] = json!(message);
    let erasure = json!({ "read_to": read_to, "messages": [shell] });
    let erase = format!("/v1/chats/{}/erase", of.id);
    let erased = device
        .send("POST", &erase, erasure.to_string().as_bytes())
        .await;
    assert_eq!(erased.status, 204);
    assert!(!works(&links[2]).await);
    // A copy from before that may hold the message, and is refused.
    let next = path(Uuid::new_v4(), of.id, &in_days(7));
    assert_eq!(device.send("PUT", &next, b"copy").await.status, 409);
    let read_to = device.changes("").await["cursor"].clone();
    let next = next.replace("read_to=0", &format!("read_to={read_to}"));
    assert_eq!(device.send("PUT", &next, b"copy").await.status, 204);

    // The others are as they were, until all end at once.
    assert!(works(&links[3]).await && works(&links[4]).await);
    assert_eq!(device.send("DELETE", "/v1/shares", b"").await.status, 204);
    assert!(!works(&links[3]).await && !works(&links[4]).await);

    let last = (a_chat(&device).await, Uuid::new_v4());
    assert_eq!(share(&device, last.1, last.0.id, b"copy").await.0, 204);
    assert!(works(&last).await);
    assert_eq!(device.send("DELETE", "/v1/vault", b"").await.status, 204);
    assert!(!works(&last).await);
    let left: i64 = sqlx::query_scalar("select count(*) from shares")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(left, 0);
}

/// However a link ends, and whoever knows its id and content.
#[sqlx::test(migrations = false)]
async fn an_address_is_used_once(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let stranger = Device::new(&device.instance, "redpill", "sk-bob").await;
    stranger.make_vault().await;
    let theirs = a_chat(&stranger).await;
    let run = async |statement: &'static str| {
        sqlx::query(statement).execute(&pool).await.unwrap();
    };
    let left = async || -> i64 {
        let count = sqlx::query_scalar("select count(*) from shares");
        count.fetch_one(&pool).await.unwrap()
    };
    // Every instance begins with it.
    let upkeep = async || {
        let _other = Instance::start(&upstream, &pool).await;
        let done = async {
            while left().await > 0 {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        };
        let done = tokio::time::timeout(Duration::from_secs(10), done);
        done.await.expect("the upkeep removes it");
    };
    for end in ["one", "all", "removed", "expiry", "date", "chat", "vault"] {
        let chat = a_chat(&device).await;
        let id = Uuid::new_v4();
        assert_eq!(share(&device, id, chat.id, b"copy").await.0, 204);
        assert_eq!(open(&device.instance, id).await.status(), 200);
        let delete = async |path: String| {
            assert_eq!(device.send("DELETE", &path, b"").await.status, 204);
        };
        match end {
            "one" => delete(format!("/v1/shares/{id}")).await,
            "all" => delete("/v1/shares".into()).await,
            "removed" => {
                run("update shares set removed_at = now()").await;
                let again = share(&device, id, chat.id, b"copy").await;
                assert_eq!(again, (409, json!("conflict")));
                delete(format!("/v1/shares/{id}")).await;
            }
            "expiry" => {
                run("update shares set expires_at = now()").await;
                let again = share(&device, id, chat.id, b"copy").await;
                assert_eq!(again, (409, json!("conflict")));
                upkeep().await;
            }
            "date" => {
                run("update chats set delete_at = now() where id in (select chat_id from shares)")
                    .await;
                // From that moment, before anything is cleared away.
                assert_eq!(open(&device.instance, id).await.status(), 404);
                upkeep().await;
            }
            "chat" => delete(format!("/v1/chats/{}", chat.id)).await,
            _ => delete("/v1/vault".into()).await,
        }
        assert_eq!(left().await, 0, "{end}");
        let taken = share(&stranger, id, theirs.id, b"another").await;
        assert_eq!(taken, (409, json!("conflict")), "{end}");
        if end != "vault" {
            let own = a_chat(&device).await;
            let taken = share(&device, id, own.id, b"copy").await;
            assert_eq!(taken, (409, json!("conflict")), "{end}");
        }
        assert_eq!(open(&device.instance, id).await.status(), 404, "{end}");
    }
}

#[sqlx::test(migrations = false)]
async fn links_have_limits(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let chat = a_chat(&device).await;
    let id = Uuid::new_v4();
    let large = vec![7; 20 * MIB + 1];
    assert_eq!(
        share(&device, id, chat.id, &large).await,
        (413, json!("tooLarge"))
    );
    let valid = path(id, chat.id, &in_days(30));
    for (wrong, status) in [
        (path(id, chat.id, &in_days(31)), 400),
        (path(id, chat.id, &in_days(-1)), 400),
        (path(id, Uuid::now_v7(), &in_days(7)), 404),
        // The settings, which are kept as a chat.
        (path(id, device.vault, &in_days(7)), 400),
        (valid.replacen("0505", "", 1), 400),
        (format!("{valid}&later=1"), 400),
    ] {
        assert_eq!(device.send("PUT", &wrong, b"copy").await.status, status);
    }
    assert_eq!(device.send("PUT", &valid, b"").await.status, 400);
    assert_eq!(device.send("PUT", &valid, &large[1..]).await.status, 204);
    // The id belongs to another link.
    let taken = share(&device, id, a_chat(&device).await.id, b"copy").await;
    assert_eq!(taken, (409, json!("conflict")));
    // Neither a sign-in key alone nor another vault gets anywhere.
    let thief = thief_of(&device);
    for (method, path) in [
        ("PUT", valid.as_str()),
        ("GET", "/v1/shares"),
        ("DELETE", "/v1/shares"),
    ] {
        assert_eq!(thief.send(method, path, b"copy").await.status, 403);
    }
    let other = device.with_other_vault([3; 32]);
    other.make_vault().await;
    let foreign = share(&other, Uuid::new_v4(), chat.id, b"copy").await;
    assert_eq!(foreign, (404, json!("notFound")));

    // Ending them makes no room for more on this day.
    for _ in 1..20 {
        let next = Uuid::new_v4();
        assert_eq!(share(&device, next, chat.id, b"copy").await.0, 204);
        let end = format!("/v1/shares/{next}");
        assert_eq!(device.send("DELETE", &end, b"").await.status, 204);
    }
    let next = async || share(&device, Uuid::new_v4(), chat.id, b"copy").await;
    assert_eq!(next().await, (429, json!("rateLimit")));
    let yesterday = "update vaults set shares_made_on = shares_made_on - 1";
    sqlx::query(yesterday).execute(&pool).await.unwrap();
    assert_eq!(next().await.0, 204);
    sqlx::query(
        "with new as (insert into share_ids select gen_random_uuid() from generate_series(1, 98) returning id)
         insert into shares (id, vault_id, chat_id, sealed_link, ciphertext, expires_at)
         select new.id, vault_id, chat_id, sealed_link, 'x', expires_at
         from new, (select * from shares limit 1) one",
    )
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(next().await, (413, json!("storageFull")));

    // An instance without a page for them makes none, and shows none.
    let without = |config: &mut Config| config.share_page = None;
    let without = Instance::start_with(&upstream, &pool, without).await;
    let elsewhere = device.at(without.address).await;
    let features = elsewhere.get("/v1/features").await.json().await;
    assert!(features.get("shares").is_none());
    // A device without the vault's key learns it from the list.
    for (instance, sharing) in [(&elsewhere, false), (&device, true)] {
        let vaults = thief_of(instance).get("/v1/vaults").await.json().await;
        assert_eq!(vaults["sharing"], sharing);
    }
    let refused = share(&elsewhere, Uuid::new_v4(), chat.id, b"copy").await;
    assert_eq!(refused, (404, json!("notFound")));
    assert_eq!(open(&elsewhere.instance, id).await.status(), 404);
}

#[sqlx::test(migrations = false)]
async fn readers_never_hold_up_an_owner(pool: PgPool) {
    let (_, _home, device) = setup(&pool).await;
    let chat = a_chat(&device).await;
    let id = Uuid::new_v4();
    assert_eq!(share(&device, id, chat.id, b"copy").await.0, 204);
    let copy = vec![7; 20 * MIB];
    sqlx::query("update shares set ciphertext = $1")
        .bind(&copy)
        .execute(&pool)
        .await
        .unwrap();
    let served = async || {
        let asked = Instant::now();
        a_chat(&device).await;
        assert_eq!(start(&device, "quick").await.1, 201);
        assert!(asked.elapsed() < Duration::from_secs(3));
    };
    // They take what they can and read nothing of it.
    let mut unread = Vec::new();
    loop {
        let answer = open(&device.instance, id).await;
        if answer.status() != 200 {
            assert_eq!(answer.status(), 429);
            break;
        }
        unread.push(answer);
    }
    assert_eq!(unread.len(), 3);
    served().await;
    // A vault that is being changed keeps no reader waiting, nor the reverse.
    unread.clear();
    let mut busy = pool.begin().await.unwrap();
    sqlx::query("select from vaults for update")
        .execute(&mut *busy)
        .await
        .unwrap();
    let whole = open(&device.instance, id).await.bytes();
    let whole = tokio::time::timeout(Duration::from_secs(3), whole).await;
    assert!(whole.unwrap().unwrap() == copy);
    busy.rollback().await.unwrap();
    // The table does not answer, and many strangers wait for it.
    let mut busy = pool.begin().await.unwrap();
    sqlx::query("lock table shares in access exclusive mode")
        .execute(&mut *busy)
        .await
        .unwrap();
    let waiting: Vec<_> = (0..60)
        .map(|_| {
            let instance = device.instance.clone();
            tokio::spawn(async move { open(&instance, Uuid::new_v4()).await.status() })
        })
        .collect();
    tokio::time::sleep(Duration::from_millis(300)).await;
    served().await;
    for waited in waiting {
        assert_eq!(waited.await.unwrap(), 503);
    }
}
