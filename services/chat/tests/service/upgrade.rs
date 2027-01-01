//! What an update finds: a database that earlier releases filled.

use std::collections::{BTreeMap, BTreeSet};

use sqlx::migrate::{MigrateError, Migrator};

use crate::*;

static MIGRATOR: Migrator = sqlx::migrate!();

/// A vault as version 1 left it. Like every frozen file it never changes.
fn frozen() -> Value {
    serde_json::from_str(include_str!("../../fixtures/frozen/v1.json")).unwrap()
}

fn id(value: &Value) -> Uuid {
    value.as_str().unwrap().parse().unwrap()
}

fn bytes(value: &Value) -> Vec<u8> {
    BASE64.decode(value.as_str().unwrap()).unwrap()
}

/// Fills what this migration made as the releases with it do. The chats are Alice's.
async fn fill(pool: &PgPool, migration: i64) {
    let frozen = frozen();
    let vault = id(&frozen["vault"]);
    let chat = id(&frozen["chats"][0]["id"]);
    match migration {
        1 => {
            sqlx::query(
                "insert into vaults (id, issuer, subject, seq, access_verifier, limit_bytes, stored_bytes)
                 values ($1, 'redpill', 'alice', 100, $2, 2147483648, 100000)",
            )
            .bind(vault)
            .bind(hex::decode(frozen["access_verifier"].as_str().unwrap()).unwrap())
            .execute(pool)
            .await
            .unwrap();
            for wrap in frozen["wraps"].as_array().unwrap() {
                sqlx::query("insert into key_wraps (vault_id, id, kind, wrapped, removal_verifier) values ($1, $2, $3, $4, $5)")
                    .bind(vault)
                    .bind(id(&wrap["id"]))
                    .bind(wrap["kind"].as_str())
                    .bind(wrap["wrapped"].as_str())
                    .bind(wrap["removal_verifier"].as_str())
                    .execute(pool)
                    .await
                    .unwrap();
            }
            let mut seq = 0;
            for chat in frozen["chats"].as_array().unwrap() {
                seq += 1;
                sqlx::query("insert into chats (vault_id, id, wrapped_key, key_version, seq) values ($1, $2, $3, 1, $4)")
                    .bind(vault)
                    .bind(id(&chat["id"]))
                    .bind(bytes(&chat["wrapped_key"]))
                    .bind(seq)
                    .execute(pool)
                    .await
                    .unwrap();
                for record in chat["records"].as_array().unwrap() {
                    seq += 1;
                    sqlx::query(
                        "insert into records (vault_id, chat_id, id, compaction, revision, seq, ciphertext)
                         values ($1, $2, $3, $4, $5, $6, $7)",
                    )
                    .bind(vault)
                    .bind(id(&chat["id"]))
                    .bind(id(&record["id"]))
                    .bind(record["content"]["value"]["role"] == "compaction")
                    .bind(record["revision"].as_i64())
                    .bind(seq)
                    .bind(bytes(&record["ciphertext"]))
                    .execute(pool)
                    .await
                    .unwrap();
                }
                for blob in chat["blobs"].as_array().unwrap() {
                    sqlx::query("insert into blobs (vault_id, chat_id, id, ciphertext) values ($1, $2, $3, $4)")
                        .bind(vault)
                        .bind(id(&chat["id"]))
                        .bind(id(&blob["id"]))
                        .bind(bytes(&blob["ciphertext"]))
                        .execute(pool)
                        .await
                        .unwrap();
                }
            }
            // A chat in the bin, one to go by its date, the marker of a deleted one, a run, and the rest.
            sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
                "insert into chats (vault_id, id, wrapped_key, key_version, seq, binned_until, delete_at, deleted_at) values
                   ('{vault}', gen_random_uuid(), 'x', 1, 60, now() + interval '9 days', null, null),
                   ('{vault}', gen_random_uuid(), 'x', 1, 61, null, now() + interval '9 days', null),
                   ('{vault}', gen_random_uuid(), null, 1, 62, null, null, now());
                 insert into runs (vault_id, id, kind, chat_id, record_id, instance, state, lease_until, ended_at)
                   values ('{vault}', gen_random_uuid(), 'reply', '{chat}', gen_random_uuid(), 'https://before', 'done', now(), now());
                 insert into people (issuer, subject, vaults_made, searches, searched_on) values ('redpill', 'alice', array[now()], 3, current_date);
                 insert into draining (instance, unfinished, seen_at) values ('https://before', 0, now());"
            )))
            .execute(pool)
            .await
            .unwrap();
        }
        2 => {
            sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
                "with made as (insert into share_ids values (gen_random_uuid()) returning id)
                   insert into shares (id, vault_id, chat_id, sealed_link, ciphertext, expires_at)
                   select id, '{vault}', '{chat}', 'link', 'copy', now() + interval '7 days' from made;
                 update vaults set shares_made = 1, shares_made_on = current_date;"
            )))
            .execute(pool)
            .await
            .unwrap();
        }
        3 => {
            sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
                "insert into computers (address, vault_id, run_id) values ('a:1', '{vault}', gen_random_uuid()), ('b:1', null, null);"
            )))
            .execute(pool)
            .await
            .unwrap();
        }
        4 => {
            sqlx::query(
                "update vaults set restored_to = now(), restored_seq = 5, restored_next = 6",
            )
            .execute(pool)
            .await
            .unwrap();
        }
        5 => {
            sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
                "insert into chats (vault_id, id, wrapped_key, key_version, seq, deleted_at) values ('{vault}', gen_random_uuid(), 'x', 1, 63, now());
                 insert into old_records (vault_id, chat_id, id, revision, ciphertext) values ('{vault}', '{chat}', gen_random_uuid(), 1, 'old');
                 update vaults set evicted_at = now();"
            )))
            .execute(pool)
            .await
            .unwrap();
        }
        6 => {
            sqlx::query("insert into guests values ('redpill', 'alice')")
                .execute(pool)
                .await
                .unwrap();
        }
        7 => {
            sqlx::query("update runs set limited = true")
                .execute(pool)
                .await
                .unwrap();
        }
        8 => {
            sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
                "insert into push_addresses (vault_id, id, kind, address, address_hash, key_version)
                   values ('{vault}', gen_random_uuid(), 'web', 'https://push.example/1', 'hash', 1);"
            )))
            .execute(pool)
            .await
            .unwrap();
        }
        9 => {
            sqlx::raw_sql(
                "update computers set used_at = now();
                 insert into pool_machines (name, app, state, machine, address) values ('computer-1', 'app', 'given', 'uuid', 'a:1');
                 insert into pool_days values (current_date, 1, now());",
            )
            .execute(pool)
            .await
            .unwrap();
        }
        10 => {
            sqlx::raw_sql("update people set research_steps = 2, researched_on = current_date; update runs set research = true;")
                .execute(pool)
                .await
                .unwrap();
        }
        11 => {
            sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
                "insert into run_files (vault_id, run_id, id, ciphertext) values ('{vault}', gen_random_uuid(), gen_random_uuid(), 'file');"
            )))
            .execute(pool)
            .await
            .unwrap();
        }
        // No table: only what may be removed.
        12 => {}
        other => panic!("fill here what migration {other} made, so that later ones meet it"),
    }
}

/// Every row of every table.
async fn rows(pool: &PgPool) -> BTreeMap<String, Vec<Value>> {
    let tables: Vec<String> = sqlx::query_scalar(
        "select tablename::text from pg_tables where schemaname = 'public' and tablename <> '_sqlx_migrations'",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    let mut all = BTreeMap::new();
    for table in tables {
        let query = format!("select to_jsonb(one)::text from {table} one");
        let rows: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(query))
            .fetch_all(pool)
            .await
            .unwrap();
        let rows: Vec<Value> = rows
            .iter()
            .map(|row| serde_json::from_str(row).unwrap())
            .collect();
        all.insert(table, rows);
    }
    all
}

#[sqlx::test(migrations = false)]
async fn no_migration_changes_what_is_stored_and_the_service_goes_on_with_it(pool: PgPool) {
    for migration in MIGRATOR.iter() {
        let before = rows(&pool).await;
        MIGRATOR.run_to(migration.version, &pool).await.unwrap();
        assert_kept(&before, &rows(&pool).await);
        fill(&pool, migration.version).await;
    }

    let frozen = frozen();
    let upstream = upstream().await;
    let home = Instance::start(&upstream, &pool).await;
    let key = bytes(&frozen["account_key"]).try_into().unwrap();
    let mut device = Device::stranger(home.address, "redpill", "sk-alice")
        .await
        .with_key(Some(key), 1);
    device.vault = id(&frozen["vault"]);
    let listed = device.vaults().await;
    assert_eq!((listed.len(), &listed[0]["id"]), (1, &frozen["vault"]));
    let by_id = |wraps: &Value| -> BTreeMap<String, [Value; 3]> {
        let wraps = wraps.as_array().unwrap().iter();
        let members = |wrap: &Value| ["kind", "wrapped", "id"].map(|name| wrap[name].clone());
        wraps
            .map(|wrap| (wrap["id"].to_string(), members(wrap)))
            .collect()
    };
    assert_eq!(by_id(&listed[0]["wraps"]), by_id(&frozen["wraps"]));
    for sample in frozen["chats"].as_array().unwrap() {
        let chat = ChatOnDevice {
            vault: device.vault,
            id: id(&sample["id"]),
            key: bytes(&sample["chat_key"]).try_into().unwrap(),
        };
        let changes = device.changes(&format!("chat={}", chat.id)).await;
        assert_eq!(changes["chats"].as_array().unwrap().len(), 1);
        assert_eq!(changes["chats"][0]["wrapped_key"], sample["wrapped_key"]);
        let samples = sample["records"].as_array().unwrap();
        assert_eq!(changes["records"].as_array().unwrap().len(), samples.len());
        for record in samples {
            let stored = chat.stored(&device, id(&record["id"])).await;
            assert_eq!(chat.open(&stored).as_ref(), Some(&record["content"]));
        }
        for blob in sample["blobs"].as_array().unwrap() {
            let path = format!("{}/blobs/{}", chat.path(), blob["id"].as_str().unwrap());
            let stored = device.get(&path).await.bytes().await;
            let blob = (chat.open_blob(id(&blob["id"]), &stored), &blob["content"]);
            assert_eq!(blob.0, blob.1.as_str().unwrap().as_bytes());
        }
    }

    // A reply of then goes on now, and keeps all it had.
    let sample = &frozen["chats"][0];
    let chat = ChatOnDevice {
        vault: device.vault,
        id: id(&sample["id"]),
        key: bytes(&sample["chat_key"]).try_into().unwrap(),
    };
    let reply = &sample["records"][1];
    let was = &reply["content"]["value"];
    let start = json!({
        "model": "quick",
        "messages": [{ "role": "user", "content": "Go on" }],
        "store": {
            "chat_id": chat.id,
            "chat_key": sample["chat_key"],
            "reply": {
                "record_id": reply["id"], "parent_id": was["parentId"], "created_at": was["createdAt"],
                "base_revision": reply["revision"], "append": true,
            },
            "records": [],
        },
    });
    let ended = device.run(Uuid::now_v7(), &start).await;
    assert_eq!(ended["state"], "done");
    let now = chat.read(&device, id(&reply["id"])).await;
    assert!(text_of(&now).starts_with("Hello 👋") && text_of(&now).len() > "Hello 👋".len());
    for member in ["id", "parentId", "createdAt", "title"] {
        assert_eq!(now[member], was[member]);
    }
    assert_eq!(now["parts"][0], was["parts"][0]);
    assert_eq!(now["responses"][0], was["responses"][0]);
}

/// Each row still has every member as it was.
fn assert_kept(before: &BTreeMap<String, Vec<Value>>, now: &BTreeMap<String, Vec<Value>>) {
    for (table, rows) in before {
        // Else this migration was not tried on it.
        assert!(!rows.is_empty(), "nothing fills {table}");
        assert_eq!(now[table].len(), rows.len(), "rows of {table}");
        for row in rows {
            let is_kept = |now: &Value| {
                let mut members = row.as_object().unwrap().iter();
                members.all(|(name, value)| now.get(name) == Some(value))
            };
            assert!(
                now[table].iter().any(is_kept),
                "a row of {table} changed: {row}"
            );
        }
    }
}

/// All that a database is made of, as the restored one is looked at too (database/lib.sh).
async fn made_of(pool: &PgPool) -> Vec<String> {
    sqlx::query_scalar(include_str!("../../database/made-of.sql"))
        .fetch_all(pool)
        .await
        .unwrap()
}

/// The steps were written side by side, so that a database may have a later one before an earlier one.
#[sqlx::test(migrations = false)]
async fn a_database_in_use_becomes_what_a_new_one_is(pool: PgPool) {
    let fresh = async || {
        sqlx::raw_sql("drop schema public cascade; create schema public;")
            .execute(&pool)
            .await
            .unwrap();
    };
    MIGRATOR.run(&pool).await.unwrap();
    let new = made_of(&pool).await;
    assert!(new.iter().any(|one| one.contains("keep_hidden_key")) && new.len() > 100);
    let all: Vec<i64> = MIGRATOR.iter().map(|one| one.version).collect();
    for applied in [
        &[1, 2, 3][..],
        &[1, 2, 3, 7],
        &[1, 2, 3, 7, 8, 10, 11],
        &[1, 2, 3, 4, 5, 7, 8, 10, 11, 12],
        &[1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12],
    ] {
        fresh().await;
        for migration in MIGRATOR.iter() {
            if !applied.contains(&migration.version) {
                continue;
            }
            let only = Migrator {
                migrations: std::borrow::Cow::Owned(vec![migration.clone()]),
                ignore_missing: true,
                ..Migrator::DEFAULT
            };
            only.run(&pool).await.unwrap();
            fill(&pool, migration.version).await;
        }
        let before = rows(&pool).await;
        MIGRATOR.run(&pool).await.unwrap();
        assert_kept(&before, &rows(&pool).await);
        assert_eq!(made_of(&pool).await, new, "from {applied:?}");
        let done: Vec<i64> = sqlx::query_scalar("select version from _sqlx_migrations order by 1")
            .fetch_all(&pool)
            .await
            .unwrap();
        assert_eq!(done, all);
    }
}

/// Of each table it is said what a restore does to it, so nobody forgets that of a new one.
/// The rehearsal compares by the same line.
#[sqlx::test]
async fn a_restore_has_an_answer_for_every_table(pool: PgPool) {
    let repairs = include_str!("../../deploy/after-restore.sql");
    let kept = repairs
        .lines()
        .find_map(|line| line.strip_prefix("-- As they were: "));
    let kept = kept.unwrap().trim_end_matches('.').split(", ");
    let changed = repairs.lines().filter_map(|line| {
        let rest = line
            .strip_prefix("update ")
            .or(line.strip_prefix("delete from "))?;
        rest.split([' ', ';']).next()
    });
    let answered: BTreeSet<&str> = kept.chain(changed).collect();
    let tables = rows(&pool).await;
    let tables: BTreeSet<&str> = tables.keys().map(String::as_str).collect();
    assert_eq!(answered, tables);
}

/// An applied migration never changes: the service would not start on a database that
/// has the earlier text of it. A new one is added to the file with its SHA-384.
#[test]
fn every_migration_is_as_it_was_applied() {
    let frozen = include_str!("../../fixtures/frozen/migrations.json");
    let frozen: BTreeMap<i64, String> = serde_json::from_str(frozen).unwrap();
    let now: BTreeMap<i64, String> = MIGRATOR
        .iter()
        .map(|migration| (migration.version, hex::encode(&migration.checksum)))
        .collect();
    assert_eq!(now, frozen);
}

/// SPEC §9: the way back from a migration is a release that repairs it, or a restore.
#[sqlx::test]
async fn a_database_of_a_later_release_is_left_alone(pool: PgPool) {
    sqlx::query(
        "insert into _sqlx_migrations (version, description, success, checksum, execution_time) values (9999, 'later', true, '', 0)",
    )
    .execute(&pool)
    .await
    .unwrap();
    let refused = MIGRATOR.run(&pool).await;
    assert!(matches!(refused, Err(MigrateError::VersionMissing(9999))));
}
