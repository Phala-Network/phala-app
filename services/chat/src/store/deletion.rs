//! What removes chats and messages: at once, from the bin, at a date, and one by one.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use sqlx::{FromRow, PgPool};
use time::OffsetDateTime;
use uuid::Uuid;

use super::chats::INVENTORY;
use super::{Chat, Inventory, Writer};
use crate::error::{ErrorKind, Result};
use crate::request::RecordIn;

/// When a chat is deleted by itself; none for never.
#[derive(Debug, Serialize, FromRow)]
pub struct DeleteDate {
    pub id: Uuid,
    #[serde(with = "time::serde::rfc3339::option")]
    pub delete_at: Option<OffsetDateTime>,
}

/// A date to set, and the state of the chat that it was worked out from.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NewDeleteDate {
    pub id: Uuid,
    pub state: i64,
    #[serde(with = "time::serde::rfc3339::option")]
    pub delete_at: Option<OffsetDateTime>,
}

/// Messages to erase, and what else holds them.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Erasure {
    /// The state of the chat that the user was shown.
    pub state: i64,
    /// What is left of each message.
    pub messages: Vec<RecordIn>,
    #[serde(default)]
    pub blobs: Vec<Uuid>,
    #[serde(default)]
    pub compactions: Vec<Uuid>,
}

/// Deletes the chats whose time in the bin is over. Their dates do nothing for now: no app
/// offers automatic deletion, and one that is left from before would be seen nowhere.
pub(super) async fn delete_due(pool: &PgPool) -> Result<()> {
    let due: Vec<(Uuid, Vec<Uuid>)> = sqlx::query_as(
        "select vault_id, array_agg(id) from chats
         where binned_until <= now() and deleted_at is null group by vault_id",
    )
    .fetch_all(pool)
    .await?;
    for (vault, chats) in due {
        for chat in chats {
            // One that is busy or gone is left for the next time.
            let Ok(mut writer) = Writer::begin(pool, vault).await else {
                break;
            };
            // Another instance may have deleted it, or a device have kept it.
            if writer.is_due(chat).await? {
                writer.delete_chat(chat).await?;
                writer.commit().await?;
            }
        }
    }
    Ok(())
}

/// Removes old markers of deleted chats. Clients that were away for longer read
/// everything again.
pub(super) async fn purge_chats(pool: &PgPool) -> Result<()> {
    const OLD: &str = "deleted_at < now() - interval '90 days'";
    let vaults: Vec<Uuid> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "select distinct vault_id from chats where {OLD}"
    )))
    .fetch_all(pool)
    .await?;
    for vault in vaults {
        // One that is busy or gone is left for the next time.
        let Ok(mut writer) = Writer::begin(pool, vault).await else {
            continue;
        };
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "with gone as (delete from chats where vault_id = $1 and {OLD} returning seq)
             update vaults set purged_seq = greatest(purged_seq, (select max(seq) from gone)) where id = $1"
        )))
        .bind(vault)
        .execute(&mut *writer.tx)
        .await?;
        writer.commit().await?;
    }
    Ok(())
}

impl Writer {
    /// Deletes a chat that is as the user was shown it. One that is gone already is no
    /// error: the answer to an earlier request may have been lost.
    pub async fn delete_shown(&mut self, id: Uuid, state: i64) -> Result<()> {
        self.require_deletable(id)?;
        match self.require_state(id, state).await {
            Err(error) if error.kind == ErrorKind::NotFound => Ok(()),
            shown => {
                shown?;
                self.delete_chat(id).await
            }
        }
    }

    /// Deletes a chat: from here on nobody sees any of it, its runs are stopped and its
    /// links end. What it held stays for a while, to be brought back (`removed`).
    pub async fn delete_chat(&mut self, id: Uuid) -> Result<()> {
        match self.chat(id).await {
            // Repeating it changes nothing.
            Err(error) if error.kind == ErrorKind::NotFound => return Ok(()),
            chat => chat?,
        };
        sqlx::query("update runs set state = 'stopped', ended_at = now() where vault_id = $1 and chat_id = $2 and state = 'running'")
            .bind(self.vault)
            .bind(id)
            .execute(&mut *self.tx)
            .await?;
        self.end_shares_of(id).await?;
        let seq = self.next_seq();
        sqlx::query(
            "update chats set delete_at = null, binned_until = null, deleted_at = now(), seq = $3, updated_at = now()
             where vault_id = $1 and id = $2",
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
        Ok(chat
            .binned_until
            .is_some_and(|date| date <= OffsetDateTime::now_utc()))
    }

    /// Puts a chat into the bin, where it stays for 30 days, and ends its links for
    /// good. Again changes nothing.
    pub async fn bin_chat(&mut self, id: Uuid) -> Result<Chat> {
        self.require_deletable(id)?;
        self.end_shares_of(id).await?;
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

    /// Of these dates those that fit a chat which has not changed since they were worked
    /// out, or that are set already, maybe by this very request: its answer may have been
    /// lost.
    pub async fn dates_that_fit(&mut self, dates: Vec<NewDeleteDate>) -> Result<Vec<DeleteDate>> {
        let chats: Vec<Inventory> = sqlx::query_as(INVENTORY)
            .bind(self.vault)
            .bind(None::<Uuid>)
            .fetch_all(&mut *self.tx)
            .await?;
        let states: HashMap<Uuid, i64> = chats.iter().map(|chat| (chat.id, chat.state)).collect();
        let set: Vec<DeleteDate> = sqlx::query_as(
            "select id, delete_at from chats where vault_id = $1 and deleted_at is null",
        )
        .bind(self.vault)
        .fetch_all(&mut *self.tx)
        .await?;
        let set: HashMap<Uuid, Option<OffsetDateTime>> =
            set.iter().map(|date| (date.id, date.delete_at)).collect();
        let fits = |date: &NewDeleteDate| {
            // The settings are refused by name.
            date.id == self.vault
                || states.get(&date.id) == Some(&date.state)
                || set.get(&date.id) == Some(&date.delete_at)
        };
        let dates = dates.into_iter().filter(fits);
        Ok(dates
            .map(|NewDeleteDate { id, delete_at, .. }| DeleteDate { id, delete_at })
            .collect())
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

    /// Writes what is left over messages, and removes every compaction that may hold
    /// them. Their images are gone for everybody, as are the chat's shared copies, of
    /// which nobody can tell here what they hold. All but the copies can be brought back (`removed`).
    pub async fn erase(&mut self, chat: Uuid, erasure: &Erasure) -> Result<()> {
        self.require_open(chat).await?;
        // The answer to the same request may have been lost.
        if self.is_erased(chat, erasure).await? {
            return Ok(());
        }
        self.require_state(chat, erasure.state).await?;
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
        // A message among the compactions, or the reverse.
        let mistaken: bool = sqlx::query_scalar(
            "select coalesce(bool_or(compaction and id = any($3) or not compaction and id = any($4)), false)
             from records where vault_id = $1 and chat_id = $2",
        )
        .bind(self.vault)
        .bind(chat)
        .bind(&messages)
        .bind(&compactions)
        .fetch_one(&mut *self.tx)
        .await?;
        if mistaken {
            return Err(ErrorKind::InvalidRequest.into());
        }
        for message in &erasure.messages {
            self.write_record(chat, message.id, message.revision, &message.ciphertext)
                .await?;
        }
        self.remove_compactions(chat, &compactions).await?;
        self.end_shares_of(chat).await?;
        sqlx::query(
            "update blobs set erased = true, erased_at = now() where not erased and vault_id = $1 and chat_id = $2 and id = any($3)",
        )
        .bind(self.vault)
        .bind(chat)
        .bind(&erasure.blobs)
        .execute(&mut *self.tx)
        .await?;
        // Instances forget the runs that wrote any of it.
        sqlx::query("update runs set record_id = null where vault_id = $1 and chat_id = $2 and record_id = any($3)")
            .bind(self.vault)
            .bind(chat)
            .bind([messages, compactions].concat())
            .execute(&mut *self.tx)
            .await?;
        // A compaction from an older copy of the chat is refused from here on, and
        // devices that follow only the chats learn of it.
        let seq = self.next_seq();
        sqlx::query(
            "update chats set erased_seq = $3, seq = $3, updated_at = now() where vault_id = $1 and id = $2",
        )
        .bind(self.vault)
        .bind(chat)
        .bind(seq)
        .execute(&mut *self.tx)
        .await?;
        Ok(())
    }

    /// Whether what it writes is there already, byte for byte, and what it removes gone.
    async fn is_erased(&mut self, chat: Uuid, erasure: &Erasure) -> Result<bool> {
        for message in &erasure.messages {
            let stored = self.record(chat, message.id).await?;
            let same = stored.is_some_and(|stored| {
                stored.revision == Some(message.revision)
                    && stored.ciphertext.as_deref() == Some(&message.ciphertext[..])
            });
            if !same {
                return Ok(false);
            }
        }
        Ok(!sqlx::query_scalar::<_, bool>(
            "select exists (select from records
               where vault_id = $1 and chat_id = $2 and id = any($3) and ciphertext is not null)
             or exists (select from blobs
               where vault_id = $1 and chat_id = $2 and id = any($4) and not erased)",
        )
        .bind(self.vault)
        .bind(chat)
        .bind(&erasure.compactions)
        .bind(&erasure.blobs)
        .fetch_one(&mut *self.tx)
        .await?)
    }

    /// Leaves a marker of each, which counts as much as the smallest record.
    async fn remove_compactions(&mut self, chat: Uuid, ids: &[Uuid]) -> Result<()> {
        let mut change = 0;
        for &id in ids {
            change += self.keep_old(chat, id).await?;
            let seq = self.next_seq();
            let was: Option<Option<i32>> = sqlx::query_scalar(
                "with old as (
                   select id, greatest(octet_length(ciphertext), 4096) as size from records
                   where vault_id = $1 and chat_id = $2 and id = $3 and ciphertext is not null
                 ), gone as (
                   update records set revision = null, ciphertext = null, seq = $4, updated_at = now()
                   from old where vault_id = $1 and chat_id = $2 and records.id = old.id
                 ) select size from old",
            )
            .bind(self.vault)
            .bind(chat)
            .bind(id)
            .bind(seq)
            .fetch_optional(&mut *self.tx)
            .await?;
            if let Some(size) = was.flatten() {
                change += 4096 - i64::from(size);
            }
        }
        self.store_bytes(change).await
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
            // A date from before does nothing.
            (Some(0), None, true),
            (None, Some(0), false),
            (Some(0), Some(1), true),
            (Some(1), Some(0), false),
        ] {
            let chat = Uuid::now_v7();
            let mut writer = Writer::begin(&pool, vault).await.unwrap();
            writer.create_chat(chat, b"wrapped", 1).await.unwrap();
            if !kept && date.is_none() {
                let new = NewRun {
                    id: run,
                    kind: RunKind::Reply,
                    reply: Some((chat, Uuid::now_v7())),
                    instance: "here",
                    state: RunState::Running,
                    lease_seconds: 60.0,
                    limited: false,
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
