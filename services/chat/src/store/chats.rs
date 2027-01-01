//! Chats, their records and blobs, and what of them changed.

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use serde::{Serialize, Serializer};
use sqlx::{FromRow, PgPool};
use time::OffsetDateTime;
use uuid::Uuid;

use super::{RunKind, Writer, cost, snapshot};
use crate::crypto::OVERHEAD;
use crate::error::{Error, ErrorKind, Result};

pub const RECORD_LIMIT: usize = 1024 * 1024;
/// What fits a record before it is sealed.
pub const RECORD_CONTENT_LIMIT: usize = RECORD_LIMIT - OVERHEAD;
pub const BLOB_LIMIT: usize = 10 * 1024 * 1024;

/// How many chats a vault may hold, with the markers of those deleted.
pub const CHATS: i64 = 20_000;
const CHANGES_PAGE: usize = 500;
const CHANGES_BYTES: i64 = 8 * 1024 * 1024;

#[derive(Debug, Serialize, FromRow)]
pub struct Record {
    pub id: Uuid,
    pub chat_id: Uuid,
    #[serde(skip)]
    pub compaction: bool,
    /// None once it is removed, as the ciphertext.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<i64>,
    pub seq: i64,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "as_base64_option"
    )]
    pub ciphertext: Option<Vec<u8>>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub deleted: bool,
    #[serde(with = "time::serde::rfc3339")]
    pub updated_at: OffsetDateTime,
}

#[derive(Debug, Serialize, FromRow)]
pub struct Chat {
    pub id: Uuid,
    pub seq: i64,
    pub deleted: bool,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "as_base64_option"
    )]
    pub wrapped_key: Option<Vec<u8>>,
    pub key_version: i32,
    #[serde(with = "time::serde::rfc3339")]
    pub created_at: OffsetDateTime,
    #[serde(with = "time::serde::rfc3339")]
    pub updated_at: OffsetDateTime,
    #[serde(
        skip_serializing_if = "Option::is_none",
        with = "time::serde::rfc3339::option"
    )]
    pub delete_at: Option<OffsetDateTime>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        with = "time::serde::rfc3339::option"
    )]
    pub binned_until: Option<OffsetDateTime>,
}

const CHAT: &str = "select id, seq, deleted_at is not null as deleted,
    case when deleted_at is null then wrapped_key end as wrapped_key, key_version,
    created_at, updated_at, delete_at, binned_until
  from chats";
const RECORD: &str = "select id, chat_id, compaction, revision, seq, ciphertext,
    ciphertext is null as deleted, updated_at
  from records";

#[derive(Debug, Serialize)]
pub struct Changes {
    pub cursor: i64,
    pub more: bool,
    pub chats: Vec<Chat>,
    pub records: Vec<Record>,
    /// Of the chat that was asked for, at the end of a read.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inventory: Option<Inventory>,
    /// Of the list, at the end of a read of it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sum: Option<String>,
}

/// A chat went from one state to the next by what a device wrote. So it knows that nothing
/// else came in between.
#[derive(Debug, Serialize)]
pub struct Written {
    pub before: i64,
    pub state: i64,
}

/// What there is of a chat, for a device to compare with what it has and with what its
/// user was shown.
#[derive(Debug, Serialize, FromRow)]
pub struct Inventory {
    pub id: Uuid,
    /// `seq` of the chat, which grows with every change of anything in it. A number never
    /// comes back for other content: after a restore of the database they go on from a
    /// greater one.
    pub state: i64,
    /// SHA-256 over a line `<id> <revision>` for each record with content, by id.
    pub sum: String,
    #[serde(
        skip_serializing_if = "Option::is_none",
        with = "time::serde::rfc3339::option"
    )]
    pub binned_until: Option<OffsetDateTime>,
}

pub(super) const INVENTORY: &str = "select chats.id, chats.binned_until, chats.seq as state,
    encode(sha256(convert_to(coalesce(string_agg(records.id::text || ' ' || records.revision || e'\n', '' order by records.id)
      filter (where records.ciphertext is not null), ''), 'UTF8')), 'hex') as sum
  from chats left join records on records.vault_id = chats.vault_id and records.chat_id = chats.id
  where chats.vault_id = $1 and chats.deleted_at is null and ($2::uuid is null or chats.id = $2)
  group by chats.vault_id, chats.id order by chats.id";

/// The same over a line `<chat> <seq> <revision of the record that describes it, or 0>` for
/// each chat: its bin, key and date count too.
const LIST_SUM: &str = "select encode(sha256(convert_to(coalesce(string_agg(chats.id::text || ' ' || chats.seq || ' ' || coalesce(records.revision, 0) || e'\n', '' order by chats.id), ''), 'UTF8')), 'hex')
  from chats left join records on records.vault_id = chats.vault_id and records.chat_id = chats.id and records.id = chats.id
  where chats.vault_id = $1 and chats.deleted_at is null";

/// Of every chat, as one consistent state.
pub async fn inventory(pool: &PgPool, vault: Uuid) -> Result<Vec<Inventory>> {
    Ok(sqlx::query_as(INVENTORY)
        .bind(vault)
        .bind(None::<Uuid>)
        .fetch_all(pool)
        .await?)
}

/// The state of a vault that took the place of a newer one.
#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct Restored {
    /// When the last thing in it was written.
    #[serde(with = "time::serde::rfc3339")]
    pub to: OffsetDateTime,
    /// Its last change number. A device that had read further has seen what came after.
    pub cursor: i64,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct ChangesFilter {
    pub chat: Option<Uuid>,
    pub summaries: bool,
    /// The cursor is from a read that began at 0 and goes on, so it misses no
    /// deletion.
    pub whole: bool,
}

pub(super) fn as_base64<S: Serializer>(bytes: &[u8], serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&BASE64.encode(bytes))
}

pub(super) fn as_base64_option<S: Serializer>(
    bytes: &Option<Vec<u8>>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&BASE64.encode(bytes.as_deref().unwrap_or_default()))
}

/// One page of what changed after a cursor. `room` is told about how large the
/// answer is before it is read, and may refuse it.
pub async fn changes(
    pool: &PgPool,
    vault: Uuid,
    after: i64,
    filter: ChangesFilter,
    room: impl FnOnce(usize) -> Result<()>,
) -> Result<Changes> {
    // What is saved meanwhile has a number after `seq`, and is in the next answer.
    let mut tx = snapshot(pool).await?;
    let (seq, purged): (i64, i64) =
        sqlx::query_as("select seq, purged_seq from vaults where id = $1 and deleted_at is null")
            .bind(vault)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(ErrorKind::NotFound)?;
    if after > 0 && after < purged && !filter.whole {
        let restored = sqlx::query_as(
            "select restored_to as \"to\", restored_seq as cursor from vaults where id = $1 and $2 < restored_next",
        )
        .bind(vault)
        .bind(after)
        .fetch_optional(&mut *tx)
        .await?;
        return Err(Error {
            restored: restored.map(Box::new),
            ..ErrorKind::Resync.into()
        });
    }
    let index: Vec<(i64, i64)> = sqlx::query_as(
        "select seq, coalesce(octet_length(wrapped_key), 0)::bigint as size from chats
           where vault_id = $1 and seq > $2 and ($3::uuid is null or id = $3)
         union all
         select seq, coalesce(octet_length(ciphertext), 0)::bigint from records
           where vault_id = $1 and seq > $2 and ($3::uuid is null or chat_id = $3) and (not $4 or id = chat_id)
             and exists (select from chats where vault_id = $1 and id = chat_id and deleted_at is null)
         order by seq limit $5",
    )
    .bind(vault)
    .bind(after)
    .bind(filter.chat)
    .bind(filter.summaries)
    .bind(CHANGES_PAGE as i64 + 1)
    .fetch_all(&mut *tx)
    .await?;
    let mut bytes = 0;
    let mut taken = 0;
    for (_, size) in index.iter().take(CHANGES_PAGE) {
        if taken > 0 && bytes + size > CHANGES_BYTES {
            break;
        }
        bytes += size;
        taken += 1;
    }
    let more = taken < index.len();
    let inventory = match filter.chat {
        Some(chat) if !more => {
            sqlx::query_as(INVENTORY)
                .bind(vault)
                .bind(chat)
                .fetch_optional(&mut *tx)
                .await?
        }
        _ => None,
    };
    let sum = if filter.chat.is_none() && !more {
        sqlx::query_scalar(LIST_SUM)
            .bind(vault)
            .fetch_one(&mut *tx)
            .await?
    } else {
        None
    };
    let Some(&(last, _)) = index[..taken].last() else {
        return Ok(Changes {
            cursor: seq.max(after),
            more: false,
            chats: Vec::new(),
            records: Vec::new(),
            inventory,
            sum,
        });
    };
    // In base64, and with what else is said of each.
    room(bytes as usize / 3 * 4 + taken * 512)?;
    let chats = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{CHAT} where vault_id = $1 and seq > $2 and seq <= $3 and ($4::uuid is null or id = $4)
         order by seq"
    )))
    .bind(vault)
    .bind(after)
    .bind(last)
    .bind(filter.chat)
    .fetch_all(&mut *tx)
    .await?;
    let records = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{RECORD} where vault_id = $1 and seq > $2 and seq <= $3
           and ($4::uuid is null or chat_id = $4) and (not $5 or id = chat_id)
           and exists (select from chats where vault_id = $1 and id = chat_id and deleted_at is null)
         order by seq"
    )))
    .bind(vault)
    .bind(after)
    .bind(last)
    .bind(filter.chat)
    .bind(filter.summaries)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Changes {
        cursor: if more { last } else { seq },
        more,
        chats,
        records,
        inventory,
        sum,
    })
}

/// `room` is told how large the blob is before it is read, and may refuse it.
pub async fn read_blob(
    pool: &PgPool,
    vault: Uuid,
    chat: Uuid,
    id: Uuid,
    room: impl FnOnce(usize) -> Result<()>,
) -> Result<Vec<u8>> {
    let from =
        "from blobs join chats on chats.vault_id = blobs.vault_id and chats.id = blobs.chat_id
         where blobs.vault_id = $1 and blobs.chat_id = $2 and blobs.id = $3 and not erased and deleted_at is null";
    // So that the room is for the very bytes that are read.
    let mut tx = snapshot(pool).await?;
    let size: Option<i32> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "select octet_length(ciphertext) {from}"
    )))
    .bind(vault)
    .bind(chat)
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?;
    room(size.ok_or(ErrorKind::NotFound)? as usize)?;
    let ciphertext = sqlx::query_scalar(sqlx::AssertSqlSafe(format!("select ciphertext {from}")))
        .bind(vault)
        .bind(chat)
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(ciphertext)
}

impl Writer {
    /// Creates a chat. The same chat with the same key again changes nothing.
    pub async fn create_chat(&mut self, id: Uuid, wrapped_key: &[u8], version: i32) -> Result<()> {
        if version != self.key_version {
            return Err(ErrorKind::Conflict.into());
        }
        let stored: Option<Option<Vec<u8>>> =
            sqlx::query_scalar("select wrapped_key from chats where vault_id = $1 and id = $2")
                .bind(self.vault)
                .bind(id)
                .fetch_optional(&mut *self.tx)
                .await?;
        match stored {
            Some(Some(key)) if key == wrapped_key => return Ok(()),
            // Another key, or a deleted chat.
            Some(_) => return Err(ErrorKind::Conflict.into()),
            None => {}
        }
        let chats: i64 = sqlx::query_scalar("select count(*) from chats where vault_id = $1")
            .bind(self.vault)
            .fetch_one(&mut *self.tx)
            .await?;
        if chats >= CHATS {
            return Err(ErrorKind::StorageFull.into());
        }
        self.store_bytes(wrapped_key.len() as i64).await?;
        let seq = self.next_seq();
        sqlx::query("insert into chats (vault_id, id, wrapped_key, key_version, seq) values ($1, $2, $3, $4, $5)")
            .bind(self.vault)
            .bind(id)
            .bind(wrapped_key)
            .bind(version)
            .bind(seq)
            .execute(&mut *self.tx)
            .await?;
        Ok(())
    }

    /// Refuses a chat that is deleted or never was.
    pub async fn chat(&mut self, id: Uuid) -> Result<Chat> {
        let chat = sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "{CHAT} where vault_id = $1 and id = $2 and deleted_at is null"
        )))
        .bind(self.vault)
        .bind(id)
        .fetch_optional(&mut *self.tx)
        .await?;
        chat.ok_or_else(|| ErrorKind::NotFound.into())
    }

    /// Refuses a chat that takes no new content.
    pub async fn require_open(&mut self, id: Uuid) -> Result<()> {
        match self.chat(id).await?.binned_until {
            Some(_) => Err(ErrorKind::Binned.into()),
            None => Ok(()),
        }
    }

    /// Refuses unless the chat is as the user was shown it, and says how it is now.
    pub async fn require_state(&mut self, id: Uuid, state: i64) -> Result<()> {
        let now: Option<Inventory> = sqlx::query_as(INVENTORY)
            .bind(self.vault)
            .bind(id)
            .fetch_optional(&mut *self.tx)
            .await?;
        let now = now.ok_or(ErrorKind::NotFound)?;
        if now.state == state {
            return Ok(());
        }
        Err(Error {
            chat: Some(Box::new(now)),
            ..ErrorKind::Conflict.into()
        })
    }

    pub async fn record(&mut self, chat: Uuid, id: Uuid) -> Result<Option<Record>> {
        Ok(sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "{RECORD} where vault_id = $1 and chat_id = $2 and id = $3"
        )))
        .bind(self.vault)
        .bind(chat)
        .bind(id)
        .fetch_optional(&mut *self.tx)
        .await?)
    }

    /// Writes a client's next revision of a record. Tells the state of the chat before and after.
    pub async fn write_record(
        &mut self,
        chat: Uuid,
        id: Uuid,
        revision: i64,
        ciphertext: &[u8],
    ) -> Result<Written> {
        if ciphertext.len() > RECORD_LIMIT {
            return Err(ErrorKind::TooLarge.into());
        }
        self.require_open(chat).await?;
        let before = self.chat(chat).await?.seq;
        let writing: bool = sqlx::query_scalar(
            "select exists (select from runs where vault_id = $1 and chat_id = $2 and record_id = $3 and state = 'running')",
        )
        .bind(self.vault)
        .bind(chat)
        .bind(id)
        .fetch_one(&mut *self.tx)
        .await?;
        if writing {
            return Err(ErrorKind::Busy.into());
        }
        let current = self.record(chat, id).await?;
        let (next, replaced) = after(&current);
        if next != Some(revision) {
            return Err(conflict(current));
        }
        let kept = self.keep_old(chat, id).await?;
        self.put_record(chat, id, RunKind::Reply, revision, ciphertext)
            .await?;
        // Once the old one is among what may go for it.
        self.store_bytes(kept + cost(ciphertext.len()) - replaced)
            .await?;
        self.touch(chat).await?;
        Ok(Written {
            before,
            state: self.seq,
        })
    }

    /// Counts a change of anything in a chat. By its number a device says which state of
    /// the chat its user was shown.
    pub(super) async fn touch(&mut self, chat: Uuid) -> Result<()> {
        let seq = self.next_seq();
        sqlx::query(
            "update chats set seq = $3, updated_at = now() where vault_id = $1 and id = $2 and deleted_at is null",
        )
        .bind(self.vault)
        .bind(chat)
        .bind(seq)
        .execute(&mut *self.tx)
        .await?;
        Ok(())
    }

    /// Writes the next revision of a run's reply, if this one is stored now.
    /// The space was reserved when the run began.
    pub async fn write_reply(
        &mut self,
        (chat, id, kind): (Uuid, Uuid, RunKind),
        stored: i64,
        ciphertext: &[u8],
        replaced: i64,
    ) -> Result<()> {
        if ciphertext.len() > RECORD_LIMIT {
            return Err(ErrorKind::TooLarge.into());
        }
        self.stored_bytes += cost(ciphertext.len()) - replaced;
        self.put_record(chat, id, kind, stored + 1, ciphertext)
            .await
    }

    /// What this revision of a reply counts, if its ciphertext begins like this.
    pub async fn reply_that_begins(
        &mut self,
        (chat, id, revision): (Uuid, Uuid, i64),
        begins: &[u8],
    ) -> Result<Option<i64>> {
        let size: Option<i32> = sqlx::query_scalar(
            "select octet_length(ciphertext) from records
             where vault_id = $1 and chat_id = $2 and id = $3 and revision = $4
               and substring(ciphertext for $5) = $6",
        )
        .bind(self.vault)
        .bind(chat)
        .bind(id)
        .bind(revision)
        .bind(begins.len() as i32)
        .bind(begins)
        .fetch_optional(&mut *self.tx)
        .await?;
        Ok(size.map(|size| cost(size as usize)))
    }

    /// Writes a record over the revision before this one, and no other. The kind
    /// counts for a new one.
    async fn put_record(
        &mut self,
        chat: Uuid,
        id: Uuid,
        kind: RunKind,
        revision: i64,
        ciphertext: &[u8],
    ) -> Result<()> {
        let seq = self.next_seq();
        let statement = if revision == 1 {
            "insert into records (vault_id, chat_id, id, revision, seq, ciphertext, compaction)
             values ($1, $2, $3, $4, $5, $6, $7)
             on conflict do nothing"
        } else {
            "update records set revision = $4, seq = $5, ciphertext = $6, updated_at = now()
             where vault_id = $1 and chat_id = $2 and id = $3 and revision = $4 - 1"
        };
        let mut write = sqlx::query(statement)
            .bind(self.vault)
            .bind(chat)
            .bind(id)
            .bind(revision)
            .bind(seq)
            .bind(ciphertext);
        if revision == 1 {
            write = write.bind(kind == RunKind::Compaction);
        }
        let written = write.execute(&mut *self.tx).await?;
        if written.rows_affected() != 1 {
            return Err(ErrorKind::Conflict.into());
        }
        Ok(())
    }

    /// Stores a blob once. The same bytes again change nothing.
    pub async fn write_blob(&mut self, chat: Uuid, id: Uuid, ciphertext: &[u8]) -> Result<()> {
        self.require_open(chat).await?;
        let same: Option<bool> = sqlx::query_scalar(
            "select ciphertext = $4 and not erased from blobs where vault_id = $1 and chat_id = $2 and id = $3",
        )
        .bind(self.vault)
        .bind(chat)
        .bind(id)
        .bind(ciphertext)
        .fetch_optional(&mut *self.tx)
        .await?;
        match same {
            Some(true) => return Ok(()),
            Some(false) => return Err(ErrorKind::Conflict.into()),
            None => {}
        }
        self.store_bytes(cost(ciphertext.len())).await?;
        sqlx::query(
            "insert into blobs (vault_id, chat_id, id, ciphertext) values ($1, $2, $3, $4)",
        )
        .bind(self.vault)
        .bind(chat)
        .bind(id)
        .bind(ciphertext)
        .execute(&mut *self.tx)
        .await?;
        self.touch(chat).await
    }

    /// Hides a blob. Its id stays taken until it is gone.
    pub async fn delete_blob(&mut self, chat: Uuid, id: Uuid) -> Result<()> {
        sqlx::query(
            "update blobs set erased = true, erased_at = now() where vault_id = $1 and chat_id = $2 and id = $3 and not erased",
        )
        .bind(self.vault)
        .bind(chat)
        .bind(id)
        .execute(&mut *self.tx)
        .await?;
        self.touch(chat).await
    }
}

/// The revision that may follow what is stored, and what that counts. None
/// follows a record that was removed.
pub fn after(current: &Option<Record>) -> (Option<i64>, i64) {
    current.as_ref().map_or((Some(1), 0), |record| {
        let bytes = record.ciphertext.as_ref().map_or(0, Vec::len);
        (record.revision.map(|revision| revision + 1), cost(bytes))
    })
}

pub fn conflict(current: Option<Record>) -> Error {
    Error {
        current: current.map(Box::new),
        ..ErrorKind::Conflict.into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::a_vault;
    use sha2::{Digest, Sha256};
    use sqlx::postgres::PgPoolOptions;

    /// Whether the content is counted first can only be seen in what the database
    /// has read of it.
    #[sqlx::test]
    async fn what_finds_no_room_is_not_read(pool: PgPool) {
        // Statistics are reported by the connection that made them.
        let options = (*pool.connect_options()).clone();
        let pool = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(options);
        let pool = pool.await.unwrap();
        let vault = a_vault(&pool).await;
        let (chat, id) = (Uuid::now_v7(), Uuid::now_v7());
        // Large, and random enough, to be stored apart from its row.
        let content: Vec<u8> = (0..1000)
            .flat_map(|n: u32| Sha256::digest(n.to_be_bytes()))
            .collect();
        let mut writer = Writer::begin(&pool, vault).await.unwrap();
        writer.create_chat(chat, b"wrapped", 1).await.unwrap();
        writer.write_record(chat, id, 1, &content).await.unwrap();
        writer.write_blob(chat, id, &content).await.unwrap();
        writer.commit().await.unwrap();
        let reads = async |table: &str| -> i64 {
            sqlx::query("select pg_stat_force_next_flush()")
                .execute(&pool)
                .await
                .unwrap();
            let reads = sqlx::query_scalar(
                "select idx_scan from pg_stat_all_tables
                 where relid = (select reltoastrelid from pg_class where oid = $1::text::regclass)",
            );
            reads.bind(table).fetch_one(&pool).await.unwrap()
        };
        let before = (reads("blobs").await, reads("records").await);
        for (full, read) in [(true, false), (false, true)] {
            let room = |size| {
                assert!(size >= content.len());
                match full {
                    true => Err(ErrorKind::RateLimit.into()),
                    false => Ok(()),
                }
            };
            let blob = read_blob(&pool, vault, chat, id, room).await;
            let page = changes(&pool, vault, 0, ChangesFilter::default(), room).await;
            assert_eq!((blob.is_ok(), page.is_ok()), (read, read));
            assert_eq!(reads("blobs").await > before.0, read, "the blob");
            assert_eq!(reads("records").await > before.1, read, "the record");
        }
    }

    /// Changes a vault while the caller, in the middle of a read, waits.
    fn meanwhile(
        pool: &PgPool,
        vault: Uuid,
        change: impl AsyncFnOnce(&mut Writer) -> Result<()> + Send,
    ) -> Result<()> {
        let options = (*pool.connect_options()).clone();
        let changed = async || {
            let pool = PgPoolOptions::new().connect_with(options).await?;
            let mut writer = Writer::begin(&pool, vault).await?;
            change(&mut writer).await?;
            writer.commit().await
        };
        let run = || tokio::runtime::Runtime::new().unwrap().block_on(changed());
        std::thread::scope(|scope| scope.spawn(run).join().unwrap())
    }

    #[sqlx::test]
    async fn a_blob_is_as_large_as_the_room_made_for_it(pool: PgPool) {
        let vault = a_vault(&pool).await;
        let (chat, id) = (Uuid::now_v7(), Uuid::now_v7());
        let mut writer = Writer::begin(&pool, vault).await.unwrap();
        writer.create_chat(chat, b"wrapped", 1).await.unwrap();
        writer.write_blob(chat, id, b"small").await.unwrap();
        writer.commit().await.unwrap();
        let replace = |size| {
            assert_eq!(size, 5);
            meanwhile(&pool, vault, async |writer| {
                sqlx::query("update blobs set ciphertext = 'much larger' where id = $1")
                    .bind(id)
                    .execute(&mut *writer.tx)
                    .await?;
                Ok(())
            })
        };
        let read = read_blob(&pool, vault, chat, id, replace).await;
        assert_eq!(read.unwrap(), b"small");
        let next = read_blob(&pool, vault, chat, id, |_| Ok(())).await;
        assert_eq!(next.unwrap(), b"much larger");
    }

    /// A reply is saved again and again while it is written.
    #[sqlx::test]
    async fn what_is_saved_during_a_read_is_in_the_next_one(pool: PgPool) {
        let vault = a_vault(&pool).await;
        let (chat, id) = (Uuid::now_v7(), Uuid::now_v7());
        let mut writer = Writer::begin(&pool, vault).await.unwrap();
        writer.create_chat(chat, b"wrapped", 1).await.unwrap();
        writer.write_record(chat, id, 1, b"first").await.unwrap();
        writer.commit().await.unwrap();
        // Room is made after the changes are listed and before their content is read.
        let save = |_| {
            meanwhile(&pool, vault, async |writer| {
                writer.write_record(chat, id, 2, b"second").await?;
                Ok(())
            })
        };
        let read = changes(&pool, vault, 0, ChangesFilter::default(), save);
        let page = read.await.unwrap();
        let revisions = |page: &Changes| -> Vec<Option<i64>> {
            page.records.iter().map(|record| record.revision).collect()
        };
        assert_eq!(revisions(&page), [Some(1)]);
        // The chat has the number after that of its record.
        assert_eq!(page.cursor, page.chats[0].seq);
        let next = changes(&pool, vault, page.cursor, ChangesFilter::default(), |_| {
            Ok(())
        });
        assert_eq!(revisions(&next.await.unwrap()), [Some(2)]);
    }

    #[sqlx::test]
    async fn who_was_away_for_long_reads_everything_once(pool: PgPool) {
        let vault = a_vault(&pool).await;
        // More than a page of chats, and the marker of a later deletion is gone.
        for statement in [
            "insert into chats (vault_id, id, wrapped_key, key_version, seq)
             select $1, gen_random_uuid(), 'x', 1, seq from generate_series(1, 1200) seq",
            "update vaults set seq = 1201, purged_seq = 1201 where id = $1",
        ] {
            let statement = sqlx::query(statement).bind(vault);
            statement.execute(&pool).await.unwrap();
        }
        let read = async |after: i64, whole: bool| {
            let filter = ChangesFilter {
                whole,
                ..ChangesFilter::default()
            };
            changes(&pool, vault, after, filter, |_| Ok(())).await
        };
        let mut page = read(0, false).await.unwrap();
        let mut chats = page.chats.len();
        assert!(page.more);
        let stored = read(page.cursor, false).await;
        assert_eq!(stored.unwrap_err().kind, ErrorKind::Resync);
        while page.more {
            page = read(page.cursor, true).await.unwrap();
            chats += page.chats.len();
        }
        assert_eq!((chats, page.cursor), (1200, 1201));
        assert!(read(page.cursor, false).await.is_ok());
    }

    #[sqlx::test]
    async fn a_vault_holds_so_many_chats(pool: PgPool) {
        let vault = a_vault(&pool).await;
        // Most of them deleted: their markers count.
        sqlx::query(
            "insert into chats (vault_id, id, key_version, seq, deleted_at)
             select $1, gen_random_uuid(), 1, 0, now() from generate_series(2, $2::bigint)",
        )
        .bind(vault)
        .bind(CHATS)
        .execute(&pool)
        .await
        .unwrap();
        let mut writer = Writer::begin(&pool, vault).await.unwrap();
        let last = Uuid::now_v7();
        writer.create_chat(last, b"wrapped", 1).await.unwrap();
        let refused = writer.create_chat(Uuid::now_v7(), b"wrapped", 1).await;
        assert_eq!(refused.unwrap_err().kind, ErrorKind::StorageFull);
        writer.create_chat(last, b"wrapped", 1).await.unwrap();
    }
}
