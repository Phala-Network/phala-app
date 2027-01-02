//! Keys and vaults: what opens one, and what a stolen sign-in key or the database
//! does not.

use crate::*;

#[sqlx::test(migrations = false)]
async fn keys_rotate_as_a_whole(pool: PgPool) {
    let (_, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let second = ChatOnDevice::new(&device);
    for chat in [&chat, &second] {
        let path = chat.path();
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
    let mut listed = device.vaults().await.remove(0);
    listed["wraps"][0]
        .as_object_mut()
        .unwrap()
        .remove("created_at");
    assert_eq!(listed["wraps"], json!([next]));
}

#[sqlx::test(migrations = false)]
async fn each_way_in_is_listed_with_the_time_it_was_made(pool: PgPool) {
    let (_upstream, _home, owner) = setup(&pool).await;
    let earlier = "update key_wraps set created_at = '2026-03-04 23:59:59+00'";
    sqlx::query(earlier).execute(&pool).await.unwrap();
    let next = wrap("recovery", b"next");
    let path = format!("/v1/keys/1/wraps/{}", next["id"].as_str().unwrap());
    assert_eq!(owner.put(&path, &next).await.status, 204);
    let listed = owner.vaults().await.remove(0);
    assert_eq!(listed["wraps"][0]["created_at"], "2026-03-04T23:59:59Z");
    let made = listed["wraps"][1]["created_at"].as_str().unwrap();
    assert!(*made > *shares::in_days(-1) && *made < *shares::in_days(1));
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
    alice.run(run, &start).await;
    // Another user, and the same user id at the other issuer.
    for (issuer, credential) in [("redpill", "sk-bob"), ("phala", "sk-alice")] {
        let other = Device::new(&alice.instance, issuer, credential).await;
        assert_ne!(other.vault, alice.vault);
        other.make_vault().await;
        assert_eq!(other.changes("").await["records"], json!([]));
        assert_eq!(other.get(&format!("/v1/runs/{run}")).await.status, 404);
    }
    for (issuer, credential, status, kind) in [
        ("phala", "sk-manual", 403, "forbidden"),
        ("phala", "sk-nameless", 403, "accountUnsupported"),
        ("redpill", "wrong", 401, "unauthorized"),
        ("elsewhere", "sk-alice", 401, "unauthorized"),
    ] {
        let stranger = Device::stranger(&alice.instance, issuer, credential).await;
        let answer = stranger.get("/v1/vaults").await;
        assert_eq!(answer.status, status, "{credential}");
        assert_eq!(answer.kind().await, kind, "{credential}");
    }
    assert_eq!(alice.delete("/v1/vault").await.status, 204);
    assert_eq!(alice.get("/v1/changes").await.status, 410);
    assert!(alice.vaults().await.is_empty());
    assert_eq!(replies(&upstream), 1);
}

#[sqlx::test(migrations = false)]
async fn a_sign_in_key_alone_reads_and_destroys_nothing(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let (run, reply, start) = chat.first_run("endless", "Hello");
    device.put_run(run, &start).await;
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
    let (share, in_a_week) = (Uuid::new_v4(), shares::in_days(7));
    let link = shares::path(share, id, &in_a_week);
    assert_eq!(device.send("PUT", &link, b"a copy").await.status, 204);
    let refused = [
        ("GET", "/v1/vault".to_owned(), &none),
        ("DELETE", "/v1/vault".into(), &none),
        ("PUT", "/v1/keys/2".into(), &rotation),
        ("PUT", format!("/v1/keys/1/wraps/{new}"), &none),
        ("DELETE", format!("/v1/keys/1/wraps/{wrap}"), &removal),
        ("GET", "/v1/changes".into(), &none),
        ("PUT", format!("/v1/chats/{new}"), &none),
        ("GET", "/v1/inventory".into(), &none),
        ("GET", "/v1/removed".into(), &none),
        ("POST", "/v1/removed".into(), &none),
        ("DELETE", format!("/v1/chats/{id}?state=1"), &none),
        ("PUT", format!("/v1/chats/{id}/bin"), &none),
        ("DELETE", format!("/v1/chats/{id}/bin"), &none),
        ("POST", "/v1/chats/delete-at".into(), &none),
        ("POST", format!("/v1/chats/{id}/erase"), &none),
        ("PUT", format!("/v1/chats/{id}/records/{reply}"), &record),
        ("PUT", format!("/v1/chats/{id}/blobs/{new}"), &none),
        ("GET", format!("/v1/chats/{id}/blobs/{new}"), &none),
        ("DELETE", format!("/v1/chats/{id}/blobs/{new}"), &none),
        ("PUT", format!("/v1/push/{new}"), &none),
        ("DELETE", format!("/v1/push/{new}"), &none),
        ("GET", "/v1/shares".into(), &none),
        ("DELETE", "/v1/shares".into(), &none),
        ("PUT", shares::path(new, id, &in_a_week), &none),
        ("DELETE", format!("/v1/shares/{share}"), &none),
        ("GET", "/v1/runs".into(), &none),
        ("PUT", format!("/v1/runs/{new}"), &temporary),
        ("PUT", format!("/v1/runs/{new}/files/{new}"), &none),
        ("GET", format!("/v1/runs/{run}"), &none),
        ("GET", format!("/v1/runs/{run}/events"), &none),
        ("GET", format!("/v1/runs/{other_run}/events"), &none),
        ("POST", format!("/v1/runs/{run}/cancel"), &none),
        ("POST", format!("/v1/runs/{run}/steer"), &none),
        ("POST", format!("/v1/runs/{run}/folder"), &none),
        ("GET", "/v1/gateway-reports/sha256:00".into(), &none),
        ("GET", "/v1/features".into(), &none),
        ("POST", "/v1/transcriptions".into(), &none),
    ];
    let stored = async || -> Vec<String> {
        let rows = "select t::text from vaults t union all select t::text from key_wraps t
             union all select t::text from chats t union all select t::text from runs t
             union all select t::text from shares t union all select t::text from push_addresses t
             union all select t::text from run_files t order by 1";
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
        // Who is let in at all does not depend on a vault.
        let invitation = thief.put("/v1/invitation", &json!({"code": "any"})).await;
        assert_eq!(invitation.status, 204);
        // An existing vault is not made anew.
        let vault = format!("/v1/vaults/{}", device.vault);
        let own = wrong.new_vault(&json!([device.vault]));
        assert_eq!(thief.put(&vault, &own).await.status, 409);
    }
    // Every operation is in one of the lists (one is there twice), or it asks for a deletion, which
    // has a test of its own.
    let api = include_str!("../../openapi.yaml");
    let sealed = api.matches("tags: [sealed]").count();
    assert_eq!(sealed, refused.len() - 1 + 4 + 1);
    assert_eq!(stored().await.len(), before);
    assert!(follower.event().await.is_some());
    assert_eq!(upstream.calls.lock().unwrap().abandoned, 0);
    assert_eq!(device.get("/v1/changes").await.status, 200);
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
    assert_eq!(refusal.kind().await, "conflict");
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
    owner.run(run, &start).await;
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
        device.put(&chat.path(), &chat.created()).await.status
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
    assert_eq!(stolen[1].delete("/v1/vault").await.status, 204);
    let refused = thief(3).try_vault().await;
    assert_eq!(refused.status, 429);
    assert_eq!(refused.kind().await, "rateLimit");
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
async fn only_who_had_the_key_learns_that_a_vault_was_deleted(pool: PgPool) {
    let (_upstream, _home, owner) = setup(&pool).await;
    let chat = ChatOnDevice::new(&owner);
    let (run, _, start) = chat.first_run("quick", "Hello");
    owner.run(run, &start).await;
    let kind = async |device: &Device, method: &str, path: &str| {
        let answer = device.send(method, path, b"").await;
        let status = answer.status;
        let answer = answer.json().await;
        let kind = answer["error"]["kind"].as_str().unwrap().to_owned();
        (status, kind, answer["vault"].as_str().map(str::to_owned))
    };
    let locked = (403, "locked".to_owned(), None);
    assert_eq!(owner.delete("/v1/vault").await.status, 204);

    let deleted = (
        410,
        "vaultDeleted".to_owned(),
        Some(owner.vault.to_string()),
    );
    for (method, path) in [
        ("GET", "/v1/vault"),
        ("DELETE", "/v1/vault"),
        ("GET", "/v1/changes"),
    ] {
        assert_eq!(kind(&owner, method, path).await, deleted, "{method} {path}");
    }
    // Another key, no key, another person with the same key.
    let bob = Device::stranger(&owner.instance, "redpill", "sk-bob").await;
    let mut bob = bob.with_key(Some(Sha256::digest("sk-alice").into()), 1);
    bob.vault = owner.vault;
    assert_eq!(bob.access_verifier(), owner.access_verifier());
    let no_key = owner.with_key(None, 1);
    for other in [thief_of(&owner), no_key, bob] {
        assert_eq!(kind(&other, "GET", "/v1/vault").await, locked);
    }
    assert!(owner.vaults().await.is_empty());
    let path = format!("/v1/vaults/{}/deletion", owner.vault);
    assert_eq!(kind(&owner, "POST", &path).await.0, 404);

    // Nothing but the row that says so is left, and it is no vault of theirs.
    for table in ["chats", "records", "blobs", "runs", "key_wraps"] {
        let count = sqlx::AssertSqlSafe(format!("select count(*) from {table}"));
        let count: i64 = sqlx::query_scalar(count).fetch_one(&pool).await.unwrap();
        assert_eq!(count, 0, "{table}");
    }
    let new = owner.with_other_vault([9; 32]);
    new.make_vault().await;
    assert_eq!(new.get("/v1/vault").await.status, 200);

    // Without the owner's mark it is no word of theirs: neither for a vault that the
    // database calls deleted, nor with the mark of another one, nor without the row.
    let say = "update vaults set deleted_at = now(),
         deletion_mark = (select deletion_mark from vaults where id = $1) where id <> $1";
    sqlx::query(say)
        .bind(owner.vault)
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(kind(&new, "GET", "/v1/vault").await, locked);
    for change in [
        "update vaults set deletion_mark = null",
        "delete from vaults",
    ] {
        sqlx::query(change).execute(&pool).await.unwrap();
        for device in [&owner, &new] {
            assert_eq!(kind(device, "GET", "/v1/vault").await, locked, "{change}");
        }
    }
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
    let wraps_of = async |vault: usize| {
        let mut wraps = owner.vaults().await[vault]["wraps"].take();
        wraps[0].as_object_mut().unwrap().remove("created_at");
        wraps
    };
    let wraps = wraps_of(0).await;
    let decoy = owner.with_other_vault([9; 32]);
    let mut copied = decoy.new_vault(&json!([owner.vault]));
    copied["wraps"] = wraps.clone();
    let path = format!("/v1/vaults/{}", decoy.vault);
    assert_eq!(decoy.put(&path, &copied).await.status, 204);
    assert_eq!(wraps_of(1).await, wraps);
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
    let refused = owner.put_run(run, &start).await;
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
    assert_eq!(alice.put_run(done, &start).await.status, 201);
    alice.ended(done).await;
    let current = chat.stored(&alice, reply).await;
    let (stored, _, start) = ChatOnDevice::new(&alice).first_run("endless", "Hello");
    let mut temporary = start.clone();
    temporary.as_object_mut().unwrap().remove("store");
    let temporary_run = Uuid::now_v7();
    for (run, start) in [(stored, start), (temporary_run, temporary)] {
        let started = alice.put_run(run, &start).await;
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
            assert_eq!(answer.kind().await, "notFound");
            assert_eq!(device.cancel(run).await.status, 404);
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
        let store = &mut start["store"];
        store["new_chat"] = Value::Null;
        store["records"] = json!([]);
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
