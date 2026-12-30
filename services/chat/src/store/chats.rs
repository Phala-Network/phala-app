//! Chats, their records and blobs, and what of them changed.

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use serde::{Serialize, Serializer};
use sqlx::{FromRow, PgPool};
use time::OffsetDateTime;
use uuid::Uuid;

use super::{Writer, cost};
use crate::crypto::OVERHEAD;
use crate::error::{Error, ErrorKind, Result};

pub const RECORD_LIMIT: usize = 1024 * 1024;
/// What fits a record before it is sealed.
pub const RECORD_CONTENT_LIMIT: usize = RECORD_LIMIT - OVERHEAD;
pub const BLOB_LIMIT: usize = 10 * 1024 * 1024;

/// How many chats a vault may hold, with the markers of those deleted.
const CHATS: i64 = 20_000;
const CHANGES_PAGE: usize = 500;
const CHANGES_BYTES: i64 = 8 * 1024 * 1024;

#[derive(Debug, Serialize, FromRow)]
pub struct Record {
    pub id: Uuid,
    pub chat_id: Uuid,
    pub revision: i64,
    pub seq: i64,
    #[serde(serialize_with = "as_base64")]
    pub ciphertext: Vec<u8>,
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
}

#[derive(Debug, Serialize)]
pub struct Changes {
    pub cursor: i64,
    pub more: bool,
    pub chats: Vec<Chat>,
    pub records: Vec<Record>,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct ChangesFilter {
    pub chat: Option<Uuid>,
    pub summaries: bool,
}

fn as_base64<S: Serializer>(bytes: &[u8], serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&BASE64.encode(bytes))
}

fn as_base64_option<S: Serializer>(
    bytes: &Option<Vec<u8>>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    as_base64(bytes.as_deref().unwrap_or_default(), serializer)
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
    // Read first: every change up to `seq` is visible to the queries below, and
    // a later one gets a higher number.
    let (seq, purged): (i64, i64) =
        sqlx::query_as("select seq, purged_seq from vaults where id = $1")
            .bind(vault)
            .fetch_optional(pool)
            .await?
            .ok_or(ErrorKind::NotFound)?;
    if after > 0 && after < purged {
        return Err(ErrorKind::Resync.into());
    }
    let index: Vec<(i64, i64)> = sqlx::query_as(
        "select seq, coalesce(octet_length(wrapped_key), 0)::bigint as size from chats
           where vault_id = $1 and seq > $2 and ($3::uuid is null or id = $3)
         union all
         select seq, octet_length(ciphertext)::bigint from records
           where vault_id = $1 and seq > $2 and ($3::uuid is null or chat_id = $3) and (not $4 or id = chat_id)
             and exists (select from chats where vault_id = $1 and id = chat_id and deleted_at is null)
         order by seq limit $5",
    )
    .bind(vault)
    .bind(after)
    .bind(filter.chat)
    .bind(filter.summaries)
    .bind(CHANGES_PAGE as i64 + 1)
    .fetch_all(pool)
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
    let Some(&(last, _)) = index[..taken].last() else {
        return Ok(Changes {
            cursor: seq.max(after),
            more: false,
            chats: Vec::new(),
            records: Vec::new(),
        });
    };
    // In base64, and with what else is said of each.
    room(bytes as usize / 3 * 4 + taken * 512)?;
    let more = taken < index.len();
    let chats = sqlx::query_as(
        "select id, seq, deleted_at is not null as deleted, wrapped_key, key_version, created_at, updated_at
         from chats where vault_id = $1 and seq > $2 and seq <= $3 and ($4::uuid is null or id = $4)
         order by seq",
    )
    .bind(vault)
    .bind(after)
    .bind(last)
    .bind(filter.chat)
    .fetch_all(pool)
    .await?;
    let records = sqlx::query_as(
        "select id, chat_id, revision, seq, ciphertext, updated_at
         from records where vault_id = $1 and seq > $2 and seq <= $3
           and ($4::uuid is null or chat_id = $4) and (not $5 or id = chat_id)
           and exists (select from chats where vault_id = $1 and id = chat_id and deleted_at is null)
         order by seq",
    )
    .bind(vault)
    .bind(after)
    .bind(last)
    .bind(filter.chat)
    .bind(filter.summaries)
    .fetch_all(pool)
    .await?;
    Ok(Changes {
        cursor: if more { last } else { last.max(seq) },
        more,
        chats,
        records,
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
         where blobs.vault_id = $1 and blobs.chat_id = $2 and blobs.id = $3 and deleted_at is null";
    let size: Option<i32> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "select octet_length(ciphertext) {from}"
    )))
    .bind(vault)
    .bind(chat)
    .bind(id)
    .fetch_optional(pool)
    .await?;
    room(size.ok_or(ErrorKind::NotFound)? as usize)?;
    sqlx::query_scalar(sqlx::AssertSqlSafe(format!("select ciphertext {from}")))
        .bind(vault)
        .bind(chat)
        .bind(id)
        .fetch_optional(pool)
        .await?
        .ok_or_else(|| ErrorKind::NotFound.into())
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
        self.store_bytes(wrapped_key.len() as i64)?;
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
    pub async fn require_chat(&mut self, id: Uuid) -> Result<()> {
        let live: Option<bool> = sqlx::query_scalar(
            "select deleted_at is null from chats where vault_id = $1 and id = $2",
        )
        .bind(self.vault)
        .bind(id)
        .fetch_optional(&mut *self.tx)
        .await?;
        if live == Some(true) {
            Ok(())
        } else {
            Err(ErrorKind::NotFound.into())
        }
    }

    /// Deletes a chat: its key goes at once, an id-only marker stays, and what it
    /// held is gone for everybody. `remove_deleted` then removes that.
    pub async fn delete_chat(&mut self, id: Uuid) -> Result<()> {
        // Repeating it changes nothing.
        let freed: Option<i32> = sqlx::query_scalar(
            "select octet_length(wrapped_key) from chats where vault_id = $1 and id = $2 and deleted_at is null",
        )
        .bind(self.vault)
        .bind(id)
        .fetch_optional(&mut *self.tx)
        .await?;
        let Some(freed) = freed else {
            return Ok(());
        };
        self.store_bytes(-i64::from(freed))?;
        sqlx::query("update runs set state = 'stopped', ended_at = now() where vault_id = $1 and chat_id = $2 and state = 'running'")
            .bind(self.vault)
            .bind(id)
            .execute(&mut *self.tx)
            .await?;
        let seq = self.next_seq();
        sqlx::query(
            "update chats set wrapped_key = null, deleted_at = now(), seq = $3, updated_at = now()
             where vault_id = $1 and id = $2",
        )
        .bind(self.vault)
        .bind(id)
        .bind(seq)
        .execute(&mut *self.tx)
        .await?;
        Ok(())
    }

    pub async fn record(&mut self, chat: Uuid, id: Uuid) -> Result<Option<Record>> {
        Ok(sqlx::query_as(
            "select id, chat_id, revision, seq, ciphertext, updated_at from records
             where vault_id = $1 and chat_id = $2 and id = $3",
        )
        .bind(self.vault)
        .bind(chat)
        .bind(id)
        .fetch_optional(&mut *self.tx)
        .await?)
    }

    /// Writes a client's next revision of a record.
    pub async fn write_record(
        &mut self,
        chat: Uuid,
        id: Uuid,
        revision: i64,
        ciphertext: &[u8],
    ) -> Result<()> {
        if ciphertext.len() > RECORD_LIMIT {
            return Err(ErrorKind::TooLarge.into());
        }
        self.require_chat(chat).await?;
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
        let (stored, replaced) = current.as_ref().map_or((0, 0), |record| {
            (record.revision, cost(record.ciphertext.len()))
        });
        if revision != stored + 1 {
            return Err(conflict(current));
        }
        self.store_bytes(cost(ciphertext.len()) - replaced)?;
        self.put_record(chat, id, revision, ciphertext).await
    }

    /// Writes the next revision of a run's reply, if this one is stored now.
    /// The space was reserved when the run began.
    pub async fn write_reply(
        &mut self,
        chat: Uuid,
        id: Uuid,
        stored: i64,
        ciphertext: &[u8],
        replaced: i64,
    ) -> Result<()> {
        if ciphertext.len() > RECORD_LIMIT {
            return Err(ErrorKind::TooLarge.into());
        }
        self.stored_bytes += cost(ciphertext.len()) - replaced;
        self.put_record(chat, id, stored + 1, ciphertext).await
    }

    /// Writes a record over the revision before this one, and no other.
    async fn put_record(
        &mut self,
        chat: Uuid,
        id: Uuid,
        revision: i64,
        ciphertext: &[u8],
    ) -> Result<()> {
        let seq = self.next_seq();
        let statement = if revision == 1 {
            "insert into records (vault_id, chat_id, id, revision, seq, ciphertext) values ($1, $2, $3, $4, $5, $6)
             on conflict do nothing"
        } else {
            "update records set revision = $4, seq = $5, ciphertext = $6, updated_at = now()
             where vault_id = $1 and chat_id = $2 and id = $3 and revision = $4 - 1"
        };
        let written = sqlx::query(statement)
            .bind(self.vault)
            .bind(chat)
            .bind(id)
            .bind(revision)
            .bind(seq)
            .bind(ciphertext)
            .execute(&mut *self.tx)
            .await?;
        if written.rows_affected() != 1 {
            return Err(ErrorKind::Conflict.into());
        }
        Ok(())
    }

    /// Stores a blob once. The same bytes again change nothing.
    pub async fn write_blob(&mut self, chat: Uuid, id: Uuid, ciphertext: &[u8]) -> Result<()> {
        self.require_chat(chat).await?;
        let stored: Option<Vec<u8>> = sqlx::query_scalar(
            "select ciphertext from blobs where vault_id = $1 and chat_id = $2 and id = $3",
        )
        .bind(self.vault)
        .bind(chat)
        .bind(id)
        .fetch_optional(&mut *self.tx)
        .await?;
        match stored {
            Some(stored) if stored == ciphertext => return Ok(()),
            Some(_) => return Err(ErrorKind::Conflict.into()),
            None => {}
        }
        self.store_bytes(cost(ciphertext.len()))?;
        sqlx::query(
            "insert into blobs (vault_id, chat_id, id, ciphertext) values ($1, $2, $3, $4)",
        )
        .bind(self.vault)
        .bind(chat)
        .bind(id)
        .bind(ciphertext)
        .execute(&mut *self.tx)
        .await?;
        Ok(())
    }

    pub async fn delete_blob(&mut self, chat: Uuid, id: Uuid) -> Result<()> {
        let freed: Option<i32> = sqlx::query_scalar(
            "delete from blobs where vault_id = $1 and chat_id = $2 and id = $3 returning greatest(octet_length(ciphertext), 4096)",
        )
        .bind(self.vault)
        .bind(chat)
        .bind(id)
        .fetch_optional(&mut *self.tx)
        .await?;
        self.store_bytes(-i64::from(freed.unwrap_or(0)))
    }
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
