//! What removes chats and messages: at once, from the bin, at a date, and one by one.

use serde::{Deserialize, Serialize};
use sqlx::{FromRow, PgPool};
use time::OffsetDateTime;
use uuid::Uuid;

use super::{Chat, Writer, take_time};
use crate::error::{ErrorKind, Result};
use crate::request::RecordIn;

/// How many chats a round of the upkeep looks up at a time.
const DUE_PAGE: usize = 1000;

/// When a chat is deleted by itself; none for never.
#[derive(Debug, Deserialize, Serialize, FromRow)]
pub struct DeleteDate {
    pub id: Uuid,
    #[serde(with = "time::serde::rfc3339::option")]
    pub delete_at: Option<OffsetDateTime>,
}

/// Messages to erase, and what else holds them.
#[derive(Deserialize)]
pub struct Erasure {
    /// Up to here the client has read the chat's changes.
    pub read_to: i64,
    /// What is left of each message.
    pub messages: Vec<RecordIn>,
    #[serde(default)]
    pub blobs: Vec<Uuid>,
    #[serde(default)]
    pub compactions: Vec<Uuid>,
}

/// Deletes the chats whose time in the bin is over or whose date has come.
pub(super) async fn delete_due(pool: &PgPool) -> Result<()> {
    loop {
        let due: Vec<(Uuid, Uuid)> = sqlx::query_as(
            "select vault_id, id from chats
             where least(delete_at, binned_until) <= now() and deleted_at is null limit $1",
        )
        .bind(DUE_PAGE as i64)
        .fetch_all(pool)
        .await?;
        for &(vault, chat) in &due {
            let mut writer = match Writer::begin(pool, vault).await {
                Err(error) if error.kind == ErrorKind::NotFound => continue,
                writer => writer?,
            };
            // Another instance may have deleted it, or a device have kept it.
            if writer.is_due(chat).await? {
                writer.delete_chat(chat).await?;
                writer.commit().await?;
            }
        }
        if due.len() < DUE_PAGE {
            return Ok(());
        }
    }
}

/// Removes old markers of deleted chats. Clients that were away for longer read
/// everything again.
pub(super) async fn purge_chats(pool: &PgPool) -> Result<()> {
    sqlx::query(
        "with gone as (
           delete from chats where deleted_at < now() - interval '90 days' returning vault_id, seq
         ), last as (
           select vault_id, max(seq) as seq from gone group by vault_id
         )
         update vaults set purged_seq = greatest(purged_seq, last.seq) from last where vaults.id = last.vault_id",
    )
    .execute(pool)
    .await?;
    Ok(())
}

impl Writer {
    /// Deletes a chat and all it holds, and leaves an id-only marker.
    pub async fn delete_chat(&mut self, id: Uuid) -> Result<()> {
        // Repeating it changes nothing.
        match self.chat(id).await {
            Err(error) if error.kind == ErrorKind::NotFound => return Ok(()),
            chat => chat?,
        };
        take_time(&mut self.tx).await?;
        sqlx::query("update runs set state = 'stopped', ended_at = now() where vault_id = $1 and chat_id = $2 and state = 'running'")
            .bind(self.vault)
            .bind(id)
            .execute(&mut *self.tx)
            .await?;
        for (delete, measure) in [
            (
                "delete from records where vault_id = $1 and chat_id = $2",
                "select coalesce(sum(greatest(octet_length(ciphertext), 4096)), 0)::bigint from records where vault_id = $1 and chat_id = $2",
            ),
            (
                "delete from blobs where vault_id = $1 and chat_id = $2",
                "select coalesce(sum(greatest(octet_length(ciphertext), 4096)), 0)::bigint from blobs where vault_id = $1 and chat_id = $2",
            ),
            (
                "update chats set wrapped_key = null, delete_at = null, binned_until = null, deleted_at = now() where vault_id = $1 and id = $2",
                "select octet_length(wrapped_key)::bigint from chats where vault_id = $1 and id = $2",
            ),
        ] {
            let freed: i64 = sqlx::query_scalar(measure)
                .bind(self.vault)
                .bind(id)
                .fetch_one(&mut *self.tx)
                .await?;
            self.store_bytes(-freed)?;
            sqlx::query(delete)
                .bind(self.vault)
                .bind(id)
                .execute(&mut *self.tx)
                .await?;
        }
        let seq = self.next_seq();
        sqlx::query(
            "update chats set seq = $3, updated_at = now() where vault_id = $1 and id = $2",
        )
        .bind(self.vault)
        .bind(id)
        .bind(seq)
        .execute(&mut *self.tx)
        .await?;
        Ok(())
    }

    async fn is_due(&mut self, id: Uuid) -> Result<bool> {
        let chat = match self.chat(id).await {
            Err(error) if error.kind == ErrorKind::NotFound => return Ok(false),
            chat => chat?,
        };
        let dates = [chat.delete_at, chat.binned_until];
        let first = dates.into_iter().flatten().min();
        Ok(first.is_some_and(|date| date <= OffsetDateTime::now_utc()))
    }

    /// Puts a chat into the bin, where it stays for 30 days. Again changes nothing.
    pub async fn bin_chat(&mut self, id: Uuid) -> Result<Chat> {
        self.require_deletable(id)?;
        self.set_bin(
            id,
            "update chats set binned_until = now() + interval '30 days', seq = $3, updated_at = now()
             where vault_id = $1 and id = $2 and deleted_at is null and binned_until is null",
        )
        .await
    }

    pub async fn restore_chat(&mut self, id: Uuid) -> Result<Chat> {
        self.set_bin(
            id,
            "update chats set binned_until = null, seq = $3, updated_at = now()
             where vault_id = $1 and id = $2 and binned_until is not null",
        )
        .await
    }

    async fn set_bin(&mut self, id: Uuid, statement: &'static str) -> Result<Chat> {
        let seq = self.next_seq();
        sqlx::query(statement)
            .bind(self.vault)
            .bind(id)
            .bind(seq)
            .execute(&mut *self.tx)
            .await?;
        self.chat(id).await
    }

    /// The settings live in the chat that has the vault's id, and stay.
    fn require_deletable(&self, chat: Uuid) -> Result<()> {
        if chat == self.vault {
            return Err(ErrorKind::InvalidRequest.into());
        }
        Ok(())
    }

    /// Sets when chats are deleted, at least a day ahead. Returns the dates of those
    /// that exist.
    pub async fn set_delete_dates(&mut self, dates: &[DeleteDate]) -> Result<Vec<DeleteDate>> {
        let (mut ids, mut times) = (Vec::new(), Vec::new());
        for date in dates {
            self.require_deletable(date.id)?;
            if ids.contains(&date.id) {
                return Err(ErrorKind::InvalidRequest.into());
            }
            ids.push(date.id);
            times.push(date.delete_at);
        }
        let before = self.seq;
        self.seq += ids.len() as i64;
        sqlx::query(
            "update chats set delete_at = new.at, seq = $4 + new.place, updated_at = now()
             from (
               select id, place, case when at is not null then greatest(at, now() + interval '24 hours') end as at
               from unnest($2::uuid[], $3::timestamptz[]) with ordinality as new (id, at, place)
             ) as new
             where vault_id = $1 and chats.id = new.id and deleted_at is null and delete_at is distinct from new.at",
        )
        .bind(self.vault)
        .bind(&ids)
        .bind(times)
        .bind(before)
        .execute(&mut *self.tx)
        .await?;
        Ok(sqlx::query_as(
            "select id, delete_at from chats where vault_id = $1 and id = any($2) and deleted_at is null",
        )
        .bind(self.vault)
        .bind(ids)
        .fetch_all(&mut *self.tx)
        .await?)
    }

    /// Writes what is left over messages, and removes their images and every
    /// compaction that may hold them.
    pub async fn erase(&mut self, chat: Uuid, erasure: &Erasure) -> Result<()> {
        self.require_open(chat).await?;
        take_time(&mut self.tx).await?;
        let messages: Vec<Uuid> = erasure.messages.iter().map(|message| message.id).collect();
        let stopped: Vec<Uuid> = sqlx::query_scalar(
            "update runs set state = 'stopped', ended_at = now()
             where vault_id = $1 and chat_id = $2 and kind = 'compaction' and state = 'running'
             returning record_id",
        )
        .bind(self.vault)
        .bind(chat)
        .fetch_all(&mut *self.tx)
        .await?;
        let compactions = [&erasure.compactions[..], &stopped].concat();
        // A message among the compactions, or the reverse; and a compaction that the
        // client has not seen.
        let (mistaken, missed): (bool, bool) = sqlx::query_as(
            "select coalesce(bool_or(compaction and id = any($3) or not compaction and id = any($4)), false),
                    coalesce(bool_or(compaction and ciphertext is not null and seq > $5 and id <> all($4)), false)
             from records where vault_id = $1 and chat_id = $2",
        )
        .bind(self.vault)
        .bind(chat)
        .bind(&messages)
        .bind(&compactions)
        .bind(erasure.read_to)
        .fetch_one(&mut *self.tx)
        .await?;
        if mistaken {
            return Err(ErrorKind::InvalidRequest.into());
        }
        if missed {
            return Err(ErrorKind::Conflict.into());
        }
        for message in &erasure.messages {
            self.write_record(chat, message.id, message.revision, &message.ciphertext)
                .await?;
        }
        self.remove_compactions(chat, &compactions).await?;
        let freed: i64 = sqlx::query_scalar(
            "with gone as (
               delete from blobs where vault_id = $1 and chat_id = $2 and id = any($3) returning ciphertext
             )
             select coalesce(sum(greatest(octet_length(ciphertext), 4096)), 0)::bigint from gone",
        )
        .bind(self.vault)
        .bind(chat)
        .bind(&erasure.blobs)
        .fetch_one(&mut *self.tx)
        .await?;
        self.store_bytes(-freed)?;
        // Instances forget the runs that wrote any of it.
        sqlx::query("update runs set record_id = null where vault_id = $1 and chat_id = $2 and record_id = any($3)")
            .bind(self.vault)
            .bind(chat)
            .bind([messages, compactions].concat())
            .execute(&mut *self.tx)
            .await?;
        // A compaction from an older copy of the chat is refused from here on.
        sqlx::query("update chats set erased_seq = $3 where vault_id = $1 and id = $2")
            .bind(self.vault)
            .bind(chat)
            .bind(self.seq)
            .execute(&mut *self.tx)
            .await?;
        Ok(())
    }

    /// Leaves a marker of each, which counts as much as the smallest record.
    async fn remove_compactions(&mut self, chat: Uuid, ids: &[Uuid]) -> Result<()> {
        let before = self.seq;
        self.seq += ids.len() as i64;
        let freed: i64 = sqlx::query_scalar(
            "with old as (
               select id, greatest(octet_length(ciphertext), 4096) - 4096 as freed, row_number() over () as place
               from records where vault_id = $1 and chat_id = $2 and id = any($3) and ciphertext is not null
             ), gone as (
               update records set revision = null, ciphertext = null, seq = $4 + old.place, updated_at = now()
               from old where vault_id = $1 and chat_id = $2 and records.id = old.id
             )
             select coalesce(sum(freed), 0)::bigint from old",
        )
        .bind(self.vault)
        .bind(chat)
        .bind(ids)
        .bind(before)
        .fetch_one(&mut *self.tx)
        .await?;
        self.store_bytes(-freed)
    }

    /// Refuses content that a client read before messages were erased.
    pub async fn require_unerased(&mut self, chat: Uuid, read_to: i64) -> Result<()> {
        let erased: i64 =
            sqlx::query_scalar("select erased_seq from chats where vault_id = $1 and id = $2")
                .bind(self.vault)
                .bind(chat)
                .fetch_one(&mut *self.tx)
                .await?;
        if read_to < erased {
            return Err(ErrorKind::Conflict.into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{NewRun, RunKind, RunState, a_vault, find_run, purge};

    #[sqlx::test]
    async fn chats_go_when_their_time_has_come(pool: PgPool) {
        let vault = a_vault(&pool).await;
        let run = Uuid::now_v7();
        let mut chats = Vec::new();
        // Days until its date, and until its time in the bin is over.
        for (date, bin, kept) in [
            (None, None, true),
            (Some(1), None, true),
            (None, Some(1), true),
            (Some(0), None, false),
            (None, Some(0), false),
            (Some(0), Some(1), false),
            (Some(1), Some(0), false),
        ] {
            let chat = Uuid::now_v7();
            let mut writer = Writer::begin(&pool, vault).await.unwrap();
            writer.create_chat(chat, b"wrapped", 1).await.unwrap();
            if !kept && bin.is_none() {
                let new = NewRun {
                    id: run,
                    kind: RunKind::Reply,
                    reply: Some((chat, Uuid::now_v7())),
                    instance: "here",
                    state: RunState::Running,
                    lease_seconds: 60.0,
                };
                writer.insert_run(new).await.unwrap();
            }
            writer.commit().await.unwrap();
            sqlx::query(
                "update chats set delete_at = now() + make_interval(days => $2),
                   binned_until = now() + make_interval(days => $3) where id = $1",
            )
            .bind(chat)
            .bind(date)
            .bind(bin)
            .execute(&pool)
            .await
            .unwrap();
            chats.push((chat, kept));
        }
        purge(&pool).await.unwrap();
        for (chat, kept) in chats {
            let mut writer = Writer::begin(&pool, vault).await.unwrap();
            assert_eq!(writer.chat(chat).await.is_ok(), kept);
        }
        let run = find_run(&pool, vault, run).await.unwrap().unwrap();
        assert_eq!(run.state, RunState::Stopped);
    }
}
