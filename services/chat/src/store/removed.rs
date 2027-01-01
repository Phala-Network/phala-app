//! What was deleted, erased or replaced. No request removes it: it stays for 7 days where
//! nobody sees it, and can be brought back. Only when the vault is full does the oldest of
//! it go earlier, for what is new.

use serde::Serialize;
use sqlx::{FromRow, PgPool};
use time::OffsetDateTime;
use uuid::Uuid;

use super::{Writer, snapshot};
use crate::error::{ErrorKind, Result};

/// How long it stays. The app and SPEC.md say so too.
pub const HIDDEN: &str = "interval '7 days'";

/// How many messages are listed at once, and how many bytes of them.
const PAGE: usize = 200;
const PAGE_BYTES: i64 = 4 * 1024 * 1024;

/// A chat that was deleted for good: by a person, or as its time had come.
#[derive(Debug, Serialize, FromRow)]
pub struct RemovedChat {
    pub id: Uuid,
    #[serde(with = "time::serde::rfc3339")]
    pub removed_at: OffsetDateTime,
    #[serde(serialize_with = "super::chats::as_base64")]
    pub wrapped_key: Vec<u8>,
    pub key_version: i32,
    /// Of the record that describes it, if there is one.
    pub revision: Option<i64>,
    #[serde(serialize_with = "super::chats::as_base64_option")]
    pub ciphertext: Option<Vec<u8>>,
}

/// An earlier revision of a message in a chat that is there.
#[derive(Debug, Serialize, FromRow)]
pub struct RemovedRecord {
    /// Where the next page begins.
    pub n: i64,
    pub chat_id: Uuid,
    pub id: Uuid,
    pub revision: i64,
    #[serde(serialize_with = "super::chats::as_base64")]
    pub ciphertext: Vec<u8>,
    #[serde(with = "time::serde::rfc3339")]
    pub removed_at: OffsetDateTime,
}

#[derive(Debug, Serialize)]
pub struct Removed {
    /// All of them, with the first page.
    pub chats: Vec<RemovedChat>,
    /// The latest first.
    pub records: Vec<RemovedRecord>,
    pub more: bool,
    /// Some of the last 7 days had to go early, as the vault was full.
    pub evicted: bool,
}

/// `before`: the `n` of the last record of the page before.
pub async fn removed(pool: &PgPool, vault: Uuid, before: Option<i64>) -> Result<Removed> {
    let mut tx = snapshot(pool).await?;
    let chats = if before.is_none() {
        sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "select chats.id, deleted_at as removed_at, wrapped_key, key_version, revision, ciphertext
             from chats left join records on records.vault_id = chats.vault_id
               and records.chat_id = chats.id and records.id = chats.id
             where chats.vault_id = $1 and wrapped_key is not null and deleted_at > now() - {HIDDEN}
             order by deleted_at desc"
        )))
        .bind(vault)
        .fetch_all(&mut *tx)
        .await?
    } else {
        Vec::new()
    };
    let mut records: Vec<RemovedRecord> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "select n, chat_id, id, revision, ciphertext, removed_at from (
           select old.*, sum(octet_length(old.ciphertext)) over (order by n desc) - octet_length(old.ciphertext) as bytes
           from old_records as old
             join chats on chats.vault_id = old.vault_id and chats.id = old.chat_id and deleted_at is null
             join records on records.vault_id = old.vault_id and records.chat_id = old.chat_id
               and records.id = old.id and not records.compaction
           where old.vault_id = $1 and ($2::bigint is null or n < $2) and removed_at > now() - {HIDDEN}
         ) placed where bytes < $3 order by n desc limit $4"
    )))
    .bind(vault)
    .bind(before)
    .bind(PAGE_BYTES)
    .bind(PAGE as i64 + 1)
    .fetch_all(&mut *tx)
    .await?;
    let found = records.len();
    records.truncate(PAGE);
    let last = records.last().map(|record| record.n);
    let more = found > PAGE
        || match last {
            Some(last) => {
                sqlx::query_scalar(
                    "select exists (select from old_records where vault_id = $1 and n < $2)",
                )
                .bind(vault)
                .bind(last)
                .fetch_one(&mut *tx)
                .await?
            }
            None => false,
        };
    let evicted = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "select coalesce(evicted_at > now() - {HIDDEN}, false) from vaults where id = $1"
    )))
    .bind(vault)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Removed {
        chats,
        records,
        more,
        evicted,
    })
}

/// Everything that is hidden, with what it counts.
const ALL_HIDDEN: &str = "
    select 'records' as place, held.chat_id, held.id, 0::bigint as revision, deleted_at as at, greatest(octet_length(ciphertext), 4096) as size
    from records as held join chats on chats.vault_id = held.vault_id and chats.id = chat_id
    where held.vault_id = $1 and deleted_at is not null
    union all
    select 'blobs', held.chat_id, held.id, 0, coalesce(deleted_at, erased_at, held.created_at), greatest(octet_length(ciphertext), 4096)
    from blobs as held join chats on chats.vault_id = held.vault_id and chats.id = chat_id
    where held.vault_id = $1 and (deleted_at is not null or erased)
    union all
    select 'old', held.chat_id, held.id, revision, least(removed_at, deleted_at), greatest(octet_length(ciphertext), 4096)
    from old_records as held join chats on chats.vault_id = held.vault_id and chats.id = chat_id
    where held.vault_id = $1";

impl Writer {
    /// Keeps the stored revision of a message before another one takes its place. The
    /// record that describes a chat is no message, and changes with every one. Tells what it
    /// counts, for `store_bytes` once the other one is there.
    pub async fn keep_old(&mut self, chat: Uuid, id: Uuid) -> Result<i64> {
        if id == chat {
            return Ok(0);
        }
        let kept: Option<i32> = sqlx::query_scalar(
            "insert into old_records (vault_id, chat_id, id, revision, ciphertext)
             select vault_id, chat_id, id, revision, ciphertext from records
             where vault_id = $1 and chat_id = $2 and id = $3 and ciphertext is not null
             on conflict do nothing
             returning greatest(octet_length(ciphertext), 4096)",
        )
        .bind(self.vault)
        .bind(chat)
        .bind(id)
        .fetch_optional(&mut *self.tx)
        .await?;
        Ok(i64::from(kept.unwrap_or(0)))
    }

    /// Makes room for so much by removing the oldest of what is hidden, and nothing else.
    pub(super) async fn evict(&mut self, need: i64) -> Result<()> {
        // The database lets nothing else take it early (migration 0012).
        self.makes_room(true).await?;
        let freed: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "with few as materialized (
               select * from (
                 select *, sum(size) over (order by at, chat_id, place, id, revision) - size as before
                 from ({ALL_HIDDEN}) as hidden
               ) as placed where before < $2
             ), gone_records as (
               delete from records as held using few where place = 'records'
                 and held.vault_id = $1 and held.chat_id = few.chat_id and held.id = few.id
             ), gone_blobs as (
               delete from blobs as held using few where place = 'blobs'
                 and held.vault_id = $1 and held.chat_id = few.chat_id and held.id = few.id
             ), gone_old as (
               delete from old_records as held using few where place = 'old'
                 and held.vault_id = $1 and held.chat_id = few.chat_id and held.id = few.id and held.revision = few.revision
             ), broken as (
               -- It cannot be brought back whole any more, and is not offered. Its rest goes with the upkeep.
               select id, octet_length(wrapped_key) as size from chats
               where vault_id = $1 and deleted_at is not null and wrapped_key is not null
                 and id in (select chat_id from few where place <> 'old')
             ), gone_keys as (
               update chats set wrapped_key = null from broken where vault_id = $1 and chats.id = broken.id
             )
             select ((select coalesce(sum(size), 0) from few) + (select coalesce(sum(size), 0) from broken))::bigint"
        )))
        .bind(self.vault)
        .bind(need)
        .fetch_one(&mut *self.tx)
        .await?;
        self.makes_room(false).await?;
        if freed == 0 {
            return Ok(());
        }
        self.stored_bytes -= freed;
        sqlx::query("update vaults set evicted_at = now() where id = $1")
            .bind(self.vault)
            .execute(&mut *self.tx)
            .await?;
        Ok(())
    }

    async fn makes_room(&mut self, does: bool) -> Result<()> {
        sqlx::query("select set_config('chat.makes_room', $1, true)")
            .bind(if does { "yes" } else { "" })
            .execute(&mut *self.tx)
            .await?;
        Ok(())
    }

    /// Brings a deleted chat back, out of the bin and without a date, for every device.
    /// One that is there already is no error: the answer may have been lost.
    pub async fn bring_back(&mut self, chat: Uuid) -> Result<()> {
        if self.chat(chat).await.is_ok() {
            return Ok(());
        }
        let back = sqlx::query(sqlx::AssertSqlSafe(format!(
            "update chats set deleted_at = null where vault_id = $1 and id = $2
               and wrapped_key is not null and key_version = $3 and deleted_at > now() - {HIDDEN}"
        )))
        .bind(self.vault)
        .bind(chat)
        .bind(self.key_version)
        .execute(&mut *self.tx)
        .await?;
        if back.rows_affected() == 0 {
            return Err(ErrorKind::NotFound.into());
        }
        // Devices have forgotten all of it, and read only what is new.
        let before = self.seq;
        let records = sqlx::query(
            "update records set seq = $3 + placed.place from (
               select id, row_number() over (order by seq) as place from records where vault_id = $1 and chat_id = $2
             ) as placed where vault_id = $1 and chat_id = $2 and records.id = placed.id",
        )
        .bind(self.vault)
        .bind(chat)
        .bind(before)
        .execute(&mut *self.tx)
        .await?;
        self.seq += records.rows_affected() as i64;
        self.touch(chat).await
    }

    /// The same for images and files of a message in a chat that is there. The message
    /// itself is written by the device, as its seal names its revision.
    pub async fn bring_back_blobs(&mut self, chat: Uuid, blobs: &[Uuid]) -> Result<()> {
        self.require_open(chat).await?;
        sqlx::query(
            "update blobs set erased = false, erased_at = null where vault_id = $1 and chat_id = $2 and id = any($3)",
        )
        .bind(self.vault)
        .bind(chat)
        .bind(blobs)
        .execute(&mut *self.tx)
        .await?;
        self.touch(chat).await
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};

    use super::*;
    use crate::access::AccessSecret;
    use crate::store::{KeyWrap, WrapKind, a_vault, remove_deleted};

    /// A chat with a message of so many bytes, deleted so many days ago if at all.
    async fn a_chat(pool: &PgPool, vault: Uuid, bytes: usize, deleted: Option<i32>) -> Uuid {
        let chat = Uuid::now_v7();
        let mut writer = Writer::begin(pool, vault).await.unwrap();
        writer.create_chat(chat, b"wrapped", 1).await.unwrap();
        for id in [Uuid::now_v7(), chat] {
            writer
                .write_record(chat, id, 1, &vec![1; bytes])
                .await
                .unwrap();
        }
        if deleted.is_some() {
            writer.delete_chat(chat).await.unwrap();
        }
        writer.commit().await.unwrap();
        sqlx::query("update chats set deleted_at = now() - make_interval(days => $2) where id = $1 and deleted_at is not null")
            .bind(chat)
            .bind(deleted)
            .execute(pool)
            .await
            .unwrap();
        chat
    }

    #[sqlx::test]
    async fn the_oldest_of_what_is_hidden_makes_room_and_nothing_that_people_see(pool: PgPool) {
        let vault = a_vault(&pool).await;
        let lives = a_chat(&pool, vault, 10_000, None).await;
        let old = a_chat(&pool, vault, 10_000, Some(5)).await;
        let young = a_chat(&pool, vault, 10_000, Some(2)).await;
        let limit = async |bytes: i64| {
            sqlx::query("update vaults set limit_bytes = $1")
                .bind(bytes)
                .execute(&pool)
                .await
                .unwrap();
        };
        let listed = async || {
            let removed = removed(&pool, vault, None).await.unwrap();
            let chats: Vec<Uuid> = removed.chats.iter().map(|chat| chat.id).collect();
            (chats, removed.evicted)
        };
        let write = async |bytes: usize| {
            let mut writer = Writer::begin(&pool, vault).await.unwrap();
            let id = Uuid::now_v7();
            writer.write_record(lives, id, 1, &vec![1; bytes]).await?;
            writer.commit().await
        };
        assert_eq!(listed().await, (vec![young, old], false));
        // Exactly full: what comes next takes the place of the oldest.
        limit(3 * (2 * 10_000 + 7)).await;
        write(5_000).await.unwrap();
        assert_eq!(listed().await, (vec![young], true));
        write(30_000).await.unwrap();
        assert_eq!(listed().await, (vec![], true));
        // Nothing is hidden any more, and what is there stays.
        let refused = write(30_000).await.unwrap_err();
        assert_eq!(refused.kind, ErrorKind::StorageFull);
        let (records, stored): (i64, i64) = sqlx::query_as(
            "select (select count(*) from records where chat_id = $1), stored_bytes from vaults",
        )
        .bind(lives)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!((records, stored), (4, 7 + 2 * 10_000 + 5_000 + 30_000));
    }

    /// What the upkeep of 02e03e08 removes, in its own words: src/store/vaults.rs there.
    const OLDER_UPKEEP: [&str; 2] = [
        "delete from blobs as held where held.erased or exists (
           select from chats where vault_id = held.vault_id and id = held.chat_id and deleted_at is not null)",
        "delete from records as held where false or exists (
           select from chats where vault_id = held.vault_id and id = held.chat_id and deleted_at is not null)",
    ];

    #[sqlx::test]
    async fn no_upkeep_of_another_release_takes_what_is_hidden_before_its_time(pool: PgPool) {
        let vault = a_vault(&pool).await;
        let [lives, gone] = [
            a_chat(&pool, vault, 10, None).await,
            a_chat(&pool, vault, 10, Some(0)).await,
        ];
        let (image, message): (Uuid, Uuid) = (
            Uuid::now_v7(),
            sqlx::query_scalar("select id from records where chat_id = $1 and id <> chat_id")
                .bind(lives)
                .fetch_one(&pool)
                .await
                .unwrap(),
        );
        let mut writer = Writer::begin(&pool, vault).await.unwrap();
        writer.write_blob(lives, image, b"image").await.unwrap();
        writer
            .write_record(lives, message, 2, b"shell")
            .await
            .unwrap();
        writer.delete_blob(lives, image).await.unwrap();
        writer.commit().await.unwrap();
        // One with a shorter time, or that takes the keys.
        let others = [
            "delete from old_records",
            "update chats set wrapped_key = null where deleted_at is not null",
        ];
        let older = async || {
            for statement in OLDER_UPKEEP.into_iter().chain(others) {
                sqlx::query(statement).execute(&pool).await.unwrap();
            }
            let held: (i64, i64, i64, i64) = sqlx::query_as(
                "select (select count(*) from records), (select count(*) from blobs), (select count(*) from old_records),
                   (select count(*) from chats where wrapped_key is not null)",
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            held
        };
        assert_eq!(older().await, (4, 1, 1, 2));
        let mut writer = Writer::begin(&pool, vault).await.unwrap();
        writer.bring_back(gone).await.unwrap();
        writer.bring_back_blobs(lives, &[image]).await.unwrap();
        writer.delete_blob(lives, image).await.unwrap();
        writer.delete_chat(gone).await.unwrap();
        writer.commit().await.unwrap();
        // Once it is over, each goes, and nothing that lives.
        sqlx::raw_sql(
            "update chats set deleted_at = deleted_at - interval '8 days'; update blobs set erased_at = erased_at - interval '8 days';
             update old_records set removed_at = removed_at - interval '8 days'",
        )
        .execute(&pool)
        .await
        .unwrap();
        assert_eq!(older().await, (2, 0, 0, 1));
    }

    #[sqlx::test]
    async fn a_new_key_in_a_full_vault_brings_nothing_back_in_part(pool: PgPool) {
        let vault = a_vault(&pool).await;
        let shown = opened_by(&pool, vault, 7).await;
        let lives = a_chat(&pool, vault, 9_000, None).await;
        let gone = a_chat(&pool, vault, 9_000, Some(1)).await;
        sqlx::query("update vaults set limit_bytes = stored_bytes")
            .execute(&pool)
            .await
            .unwrap();
        let wrap = KeyWrap {
            id: Uuid::new_v4(),
            kind: WrapKind::Recovery,
            wrapped: "w".repeat(200),
            removal_verifier: String::new(),
        };
        let keys = HashMap::from([(lives, b"next".to_vec()), (gone, b"next".to_vec())]);
        let mut writer = Writer::begin(&pool, vault).await.unwrap();
        writer
            .rotate_key(2, &shown, [8; 32], &[wrap], &keys)
            .await
            .unwrap();
        writer.commit().await.unwrap();
        let removed = removed(&pool, vault, None).await.unwrap();
        assert!(removed.chats.is_empty() && removed.evicted);
        remove_deleted(&pool, vault).await.unwrap();
        let stored: i64 = sqlx::query_scalar("select stored_bytes from vaults")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(stored, 2 * 9_000 + 4 + 200);
    }

    #[sqlx::test]
    async fn a_full_vault_can_still_be_erased_from(pool: PgPool) {
        let vault = a_vault(&pool).await;
        let chat = a_chat(&pool, vault, 10_000, None).await;
        sqlx::query("update vaults set limit_bytes = stored_bytes")
            .execute(&pool)
            .await
            .unwrap();
        let id: Uuid = sqlx::query_scalar("select id from records where id <> chat_id")
            .fetch_one(&pool)
            .await
            .unwrap();
        let mut writer = Writer::begin(&pool, vault).await.unwrap();
        writer.write_record(chat, id, 2, b"shell").await.unwrap();
        writer.commit().await.unwrap();
        // For want of room it does not stay, and that is said.
        let removed = removed(&pool, vault, None).await.unwrap();
        assert!(removed.records.is_empty() && removed.evicted);
    }

    /// The secret that opens the vault from now on.
    async fn opened_by(pool: &PgPool, vault: Uuid, secret: u8) -> AccessSecret {
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(
            "x-access-secret",
            BASE64.encode([secret; 32]).parse().unwrap(),
        );
        let shown = AccessSecret::from_headers(&headers).unwrap();
        sqlx::query("update vaults set access_verifier = $1, subject = id::text where id = $2")
            .bind(&shown.verifier()[..])
            .bind(vault)
            .execute(pool)
            .await
            .unwrap();
        shown
    }

    #[sqlx::test]
    async fn a_deleted_chat_outlasts_a_change_of_the_key_if_the_device_knows_of_it(pool: PgPool) {
        for knows in [true, false] {
            let vault = a_vault(&pool).await;
            let shown = opened_by(&pool, vault, 7).await;
            let lives = a_chat(&pool, vault, 1, None).await;
            let gone = a_chat(&pool, vault, 1, Some(1)).await;
            let mut keys = HashMap::from([(lives, b"next".to_vec())]);
            if knows {
                keys.insert(gone, b"next".to_vec());
            }
            let mut writer = Writer::begin(&pool, vault).await.unwrap();
            let wraps = [KeyWrap {
                id: Uuid::new_v4(),
                kind: WrapKind::Recovery,
                wrapped: String::new(),
                removal_verifier: String::new(),
            }];
            writer
                .rotate_key(2, &shown, [8; 32], &wraps, &keys)
                .await
                .unwrap();
            writer.commit().await.unwrap();
            let mut writer = Writer::begin(&pool, vault).await.unwrap();
            assert_eq!(writer.bring_back(gone).await.is_ok(), knows);
        }
    }
}
