//! The database. It holds ciphertext, sizes, times and ids, and nothing else.
//!
//! Every change to an account goes through a `Writer`, which holds the
//! account's row lock until it commits. So changes of one account happen one
//! after another, on every instance, and are seen in the order of their numbers.

use std::collections::HashMap;

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use serde::{Deserialize, Serialize, Serializer};
use sha2::{Digest, Sha256};
use sqlx::{FromRow, PgPool, Postgres, Transaction};
use time::OffsetDateTime;
use uuid::Uuid;

use crate::error::{Error, ErrorKind, Result};

pub static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!();

/// The channel on which instances tell each other which account changed.
pub const CHANGED: &str = "chat_account_changed";

pub const RECORD_LIMIT: usize = 1024 * 1024;
pub const BLOB_LIMIT: usize = 10 * 1024 * 1024;
pub const ACCOUNT_LIMIT: i64 = 2 * 1024 * 1024 * 1024;
const CHANGES_PAGE: usize = 500;
const CHANGES_BYTES: i64 = 8 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[serde(rename_all = "snake_case")]
#[sqlx(type_name = "text", rename_all = "snake_case")]
pub enum RunState {
    Running,
    Done,
    Stopped,
    Failed,
    Interrupted,
}

#[derive(Clone, Debug, Serialize, FromRow)]
pub struct Run {
    pub id: Uuid,
    pub instance: String,
    pub state: RunState,
    #[serde(with = "time::serde::timestamp::milliseconds")]
    pub started_at: OffsetDateTime,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chat_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub record_id: Option<Uuid>,
}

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

#[derive(Debug, Serialize, FromRow)]
pub struct Account {
    #[serde(rename = "account_id")]
    pub id: Uuid,
    pub key_version: i32,
    pub stored_bytes: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[serde(rename_all = "snake_case")]
#[sqlx(type_name = "text", rename_all = "snake_case")]
pub enum WrapKind {
    Passkey,
    Recovery,
}

#[derive(Debug, PartialEq, Serialize, Deserialize, FromRow)]
pub struct KeyWrap {
    pub id: Uuid,
    pub kind: WrapKind,
    pub wrapped: String,
    pub removal_verifier: String,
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

/// The account of an issuer's user, made on first use.
pub async fn open_account(pool: &PgPool, issuer: &str, subject: &str) -> Result<Account> {
    sqlx::query(
        "insert into accounts (id, issuer, subject) values ($1, $2, $3) on conflict do nothing",
    )
    .bind(Uuid::new_v4())
    .bind(issuer)
    .bind(subject)
    .execute(pool)
    .await?;
    find_account(pool, issuer, subject).await
}

pub async fn find_account(pool: &PgPool, issuer: &str, subject: &str) -> Result<Account> {
    sqlx::query_as(
        "select id, key_version, stored_bytes from accounts where issuer = $1 and subject = $2",
    )
    .bind(issuer)
    .bind(subject)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ErrorKind::NotFound.into())
}

pub async fn delete_account(pool: &PgPool, account: Uuid) -> Result<()> {
    // Its runs go with it: their instances find no row and stop.
    sqlx::query("delete from accounts where id = $1")
        .bind(account)
        .execute(pool)
        .await?;
    Ok(())
}

pub async fn key_wraps(pool: &PgPool, account: Uuid) -> Result<Vec<KeyWrap>> {
    Ok(sqlx::query_as(
        "select id, kind, wrapped, removal_verifier from key_wraps where account_id = $1 order by created_at, id",
    )
    .bind(account)
    .fetch_all(pool)
    .await?)
}

pub async fn read_blob(pool: &PgPool, account: Uuid, chat: Uuid, id: Uuid) -> Result<Vec<u8>> {
    sqlx::query_scalar(
        "select ciphertext from blobs where account_id = $1 and chat_id = $2 and id = $3",
    )
    .bind(account)
    .bind(chat)
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ErrorKind::NotFound.into())
}

/// One page of what changed after a cursor.
pub async fn changes(
    pool: &PgPool,
    account: Uuid,
    after: i64,
    filter: ChangesFilter,
) -> Result<Changes> {
    // Read first: every change up to `seq` is visible to the queries below, and
    // a later one gets a higher number.
    let (seq, purged): (i64, i64) =
        sqlx::query_as("select seq, purged_seq from accounts where id = $1")
            .bind(account)
            .fetch_optional(pool)
            .await?
            .ok_or(ErrorKind::NotFound)?;
    if after > 0 && after < purged {
        return Err(ErrorKind::Resync.into());
    }
    let index: Vec<(i64, i64)> = sqlx::query_as(
        "select seq, 0::bigint as size from chats
           where account_id = $1 and seq > $2 and ($3::uuid is null or id = $3)
         union all
         select seq, octet_length(ciphertext)::bigint from records
           where account_id = $1 and seq > $2 and ($3::uuid is null or chat_id = $3) and (not $4 or id = chat_id)
         order by seq limit $5",
    )
    .bind(account)
    .bind(after)
    .bind(filter.chat)
    .bind(filter.summaries)
    .bind(CHANGES_PAGE as i64 + 1)
    .fetch_all(pool)
    .await?;
    let mut bytes = 0;
    let taken = index
        .iter()
        .take(CHANGES_PAGE)
        .take_while(|(_, size)| {
            let first = bytes == 0;
            bytes += size;
            first || bytes <= CHANGES_BYTES
        })
        .count();
    let Some(&(last, _)) = index[..taken].last() else {
        return Ok(Changes {
            cursor: seq.max(after),
            more: false,
            chats: Vec::new(),
            records: Vec::new(),
        });
    };
    let more = taken < index.len();
    let chats = sqlx::query_as(
        "select id, seq, deleted_at is not null as deleted, wrapped_key, key_version, created_at, updated_at
         from chats where account_id = $1 and seq > $2 and seq <= $3 and ($4::uuid is null or id = $4)
         order by seq",
    )
    .bind(account)
    .bind(after)
    .bind(last)
    .bind(filter.chat)
    .fetch_all(pool)
    .await?;
    let records = sqlx::query_as(
        "select id, chat_id, revision, seq, ciphertext, updated_at
         from records where account_id = $1 and seq > $2 and seq <= $3
           and ($4::uuid is null or chat_id = $4) and (not $5 or id = chat_id)
         order by seq",
    )
    .bind(account)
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

const RUN: &str =
    "select id, instance, state, created_at as started_at, error, chat_id, record_id from runs";

/// A run whose instance stopped renewing its lease is over.
async fn expire_runs(pool: &PgPool) -> Result<()> {
    sqlx::query(
        "update runs set state = 'interrupted', ended_at = now() where state = 'running' and lease_until < now()",
    )
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn find_run(pool: &PgPool, account: Uuid, id: Uuid) -> Result<Option<Run>> {
    expire_runs(pool).await?;
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{RUN} where account_id = $1 and id = $2"
    )))
    .bind(account)
    .bind(id)
    .fetch_optional(pool)
    .await?)
}

pub async fn active_runs(pool: &PgPool, account: Uuid) -> Result<Vec<Run>> {
    expire_runs(pool).await?;
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{RUN} where account_id = $1 and state = 'running' order by created_at"
    )))
    .bind(account)
    .fetch_all(pool)
    .await?)
}

/// The revision of a run's stored reply.
pub async fn reply_revision(pool: &PgPool, account: Uuid, run: &Run) -> Result<Option<i64>> {
    Ok(sqlx::query_scalar(
        "select revision from records where account_id = $1 and chat_id = $2 and id = $3",
    )
    .bind(account)
    .bind(run.chat_id)
    .bind(run.record_id)
    .fetch_optional(pool)
    .await?)
}

/// Ends the runs that an earlier process at this address left behind.
pub async fn interrupt_instance(pool: &PgPool, instance: &str) -> Result<()> {
    sqlx::query("update runs set state = 'interrupted', ended_at = now() where instance = $1 and state = 'running'")
        .bind(instance)
        .execute(pool)
        .await?;
    Ok(())
}

/// Renews the leases of these runs and returns those that are still running.
pub async fn renew_leases(
    pool: &PgPool,
    runs: &[(Uuid, Uuid)],
    lease_seconds: f64,
) -> Result<Vec<(Uuid, Uuid)>> {
    let (accounts, ids): (Vec<_>, Vec<_>) = runs.iter().copied().unzip();
    Ok(sqlx::query_as(
        "update runs set lease_until = now() + make_interval(secs => $3)
         where state = 'running' and (account_id, id) in (select * from unnest($1::uuid[], $2::uuid[]))
         returning account_id, id",
    )
    .bind(accounts)
    .bind(ids)
    .bind(lease_seconds)
    .fetch_all(pool)
    .await?)
}

/// Removes what is kept for a time only: runs, and the markers of deleted chats.
pub async fn purge(pool: &PgPool) -> Result<()> {
    expire_runs(pool).await?;
    sqlx::query(
        "delete from runs where state <> 'running' and created_at < now() - interval '48 hours'",
    )
    .execute(pool)
    .await?;
    sqlx::query(
        "with gone as (
           delete from chats where deleted_at < now() - interval '90 days' returning account_id, seq
         ), last as (
           select account_id, max(seq) as seq from gone group by account_id
         )
         update accounts set purged_seq = greatest(purged_seq, last.seq) from last where accounts.id = last.account_id",
    )
    .execute(pool)
    .await?;
    Ok(())
}

/// A new run, or an id that must never start.
pub struct NewRun<'a> {
    pub id: Uuid,
    /// The chat and the reply record; none for a temporary chat.
    pub reply: Option<(Uuid, Uuid)>,
    pub instance: &'a str,
    pub state: RunState,
    pub lease_seconds: f64,
}

/// A transaction that holds the account's lock.
pub struct Writer {
    tx: Transaction<'static, Postgres>,
    account: Uuid,
    seq: i64,
    key_version: i32,
    stored_bytes: i64,
}

impl Writer {
    pub async fn begin(pool: &PgPool, account: Uuid) -> Result<Self> {
        let mut tx = pool.begin().await?;
        let (seq, key_version, stored_bytes) = sqlx::query_as(
            "select seq, key_version, stored_bytes from accounts where id = $1 for update",
        )
        .bind(account)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(ErrorKind::NotFound)?;
        Ok(Self {
            tx,
            account,
            seq,
            key_version,
            stored_bytes,
        })
    }

    pub async fn commit(mut self) -> Result<()> {
        sqlx::query(
            "update accounts set seq = $2, key_version = $3, stored_bytes = $4 where id = $1",
        )
        .bind(self.account)
        .bind(self.seq)
        .bind(self.key_version)
        .bind(self.stored_bytes)
        .execute(&mut *self.tx)
        .await?;
        sqlx::query("select pg_notify($1, $2)")
            .bind(CHANGED)
            .bind(self.account.to_string())
            .execute(&mut *self.tx)
            .await?;
        self.tx.commit().await?;
        Ok(())
    }

    fn next_seq(&mut self) -> i64 {
        self.seq += 1;
        self.seq
    }

    /// Refuses to grow a full account.
    fn store_bytes(&mut self, change: i64) -> Result<()> {
        self.stored_bytes += change;
        if change > 0 && self.stored_bytes > ACCOUNT_LIMIT {
            return Err(ErrorKind::StorageFull.into());
        }
        Ok(())
    }

    /// Creates a chat. The same chat with the same key again changes nothing.
    pub async fn create_chat(&mut self, id: Uuid, wrapped_key: &[u8], version: i32) -> Result<()> {
        if version != self.key_version || version == 0 {
            return Err(ErrorKind::Conflict.into());
        }
        let stored: Option<Option<Vec<u8>>> =
            sqlx::query_scalar("select wrapped_key from chats where account_id = $1 and id = $2")
                .bind(self.account)
                .bind(id)
                .fetch_optional(&mut *self.tx)
                .await?;
        match stored {
            Some(Some(key)) if key == wrapped_key => return Ok(()),
            // Another key, or a deleted chat.
            Some(_) => return Err(ErrorKind::Conflict.into()),
            None => {}
        }
        let seq = self.next_seq();
        sqlx::query("insert into chats (account_id, id, wrapped_key, key_version, seq) values ($1, $2, $3, $4, $5)")
            .bind(self.account)
            .bind(id)
            .bind(wrapped_key)
            .bind(version)
            .bind(seq)
            .execute(&mut *self.tx)
            .await?;
        Ok(())
    }

    async fn require_chat(&mut self, id: Uuid) -> Result<()> {
        let live: Option<bool> = sqlx::query_scalar(
            "select deleted_at is null from chats where account_id = $1 and id = $2",
        )
        .bind(self.account)
        .bind(id)
        .fetch_optional(&mut *self.tx)
        .await?;
        if live == Some(true) {
            Ok(())
        } else {
            Err(ErrorKind::NotFound.into())
        }
    }

    /// Deletes a chat and all it holds, and leaves an id-only marker.
    pub async fn delete_chat(&mut self, id: Uuid) -> Result<()> {
        // Repeating it changes nothing.
        if self.require_chat(id).await.is_err() {
            return Ok(());
        }
        sqlx::query("update runs set state = 'stopped', ended_at = now() where account_id = $1 and chat_id = $2 and state = 'running'")
            .bind(self.account)
            .bind(id)
            .execute(&mut *self.tx)
            .await?;
        for (delete, measure) in [
            (
                "delete from records where account_id = $1 and chat_id = $2",
                "select coalesce(sum(octet_length(ciphertext)), 0)::bigint from records where account_id = $1 and chat_id = $2",
            ),
            (
                "delete from blobs where account_id = $1 and chat_id = $2",
                "select coalesce(sum(octet_length(ciphertext)), 0)::bigint from blobs where account_id = $1 and chat_id = $2",
            ),
        ] {
            let freed: i64 = sqlx::query_scalar(measure)
                .bind(self.account)
                .bind(id)
                .fetch_one(&mut *self.tx)
                .await?;
            self.store_bytes(-freed)?;
            sqlx::query(delete)
                .bind(self.account)
                .bind(id)
                .execute(&mut *self.tx)
                .await?;
        }
        let seq = self.next_seq();
        sqlx::query("update chats set wrapped_key = null, seq = $3, updated_at = now(), deleted_at = now() where account_id = $1 and id = $2")
            .bind(self.account)
            .bind(id)
            .bind(seq)
            .execute(&mut *self.tx)
            .await?;
        Ok(())
    }

    pub async fn record(&mut self, chat: Uuid, id: Uuid) -> Result<Option<Record>> {
        Ok(sqlx::query_as(
            "select id, chat_id, revision, seq, ciphertext, updated_at from records
             where account_id = $1 and chat_id = $2 and id = $3",
        )
        .bind(self.account)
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
            "select exists (select from runs where account_id = $1 and chat_id = $2 and record_id = $3
               and state = 'running' and lease_until >= now())",
        )
        .bind(self.account)
        .bind(chat)
        .bind(id)
        .fetch_one(&mut *self.tx)
        .await?;
        if writing {
            return Err(ErrorKind::Busy.into());
        }
        let current = self.record(chat, id).await?;
        let (stored, size) = current
            .as_ref()
            .map_or((0, 0), |record| (record.revision, record.ciphertext.len()));
        if revision != stored + 1 {
            return Err(conflict(current));
        }
        self.store_bytes(ciphertext.len() as i64 - size as i64)?;
        self.put_record(chat, id, revision, ciphertext).await
    }

    /// Writes the reply of a run. The caller has checked the revision before it.
    /// A full account still gets the end of a reply it has paid for.
    pub async fn write_reply(
        &mut self,
        chat: Uuid,
        id: Uuid,
        revision: i64,
        ciphertext: &[u8],
        replaced: usize,
    ) -> Result<()> {
        self.stored_bytes += ciphertext.len() as i64 - replaced as i64;
        self.put_record(chat, id, revision, ciphertext).await
    }

    async fn put_record(
        &mut self,
        chat: Uuid,
        id: Uuid,
        revision: i64,
        ciphertext: &[u8],
    ) -> Result<()> {
        let seq = self.next_seq();
        sqlx::query(
            "insert into records (account_id, chat_id, id, revision, seq, ciphertext) values ($1, $2, $3, $4, $5, $6)
             on conflict (account_id, chat_id, id) do update
               set revision = excluded.revision, seq = excluded.seq, ciphertext = excluded.ciphertext, updated_at = now()",
        )
        .bind(self.account)
        .bind(chat)
        .bind(id)
        .bind(revision)
        .bind(seq)
        .bind(ciphertext)
        .execute(&mut *self.tx)
        .await?;
        Ok(())
    }

    /// Stores a blob once. The same bytes again change nothing.
    pub async fn write_blob(&mut self, chat: Uuid, id: Uuid, ciphertext: &[u8]) -> Result<()> {
        self.require_chat(chat).await?;
        let stored: Option<Vec<u8>> = sqlx::query_scalar(
            "select ciphertext from blobs where account_id = $1 and chat_id = $2 and id = $3",
        )
        .bind(self.account)
        .bind(chat)
        .bind(id)
        .fetch_optional(&mut *self.tx)
        .await?;
        match stored {
            Some(stored) if stored == ciphertext => return Ok(()),
            Some(_) => return Err(ErrorKind::Conflict.into()),
            None => {}
        }
        self.store_bytes(ciphertext.len() as i64)?;
        sqlx::query(
            "insert into blobs (account_id, chat_id, id, ciphertext) values ($1, $2, $3, $4)",
        )
        .bind(self.account)
        .bind(chat)
        .bind(id)
        .bind(ciphertext)
        .execute(&mut *self.tx)
        .await?;
        Ok(())
    }

    pub async fn delete_blob(&mut self, chat: Uuid, id: Uuid) -> Result<()> {
        let freed: Option<i32> = sqlx::query_scalar(
            "delete from blobs where account_id = $1 and chat_id = $2 and id = $3 returning octet_length(ciphertext)",
        )
        .bind(self.account)
        .bind(chat)
        .bind(id)
        .fetch_optional(&mut *self.tx)
        .await?;
        self.store_bytes(-i64::from(freed.unwrap_or(0)))
    }

    /// Sets the first account key, or replaces it with every wrap and chat key.
    pub async fn set_key(
        &mut self,
        version: i32,
        wraps: &[KeyWrap],
        chat_keys: &HashMap<Uuid, Vec<u8>>,
    ) -> Result<()> {
        if !wraps.iter().any(|wrap| wrap.kind == WrapKind::Recovery) {
            return Err(ErrorKind::InvalidRequest.into());
        }
        let chats: Vec<Uuid> = sqlx::query_scalar(
            "select id from chats where account_id = $1 and deleted_at is null order by id",
        )
        .bind(self.account)
        .fetch_all(&mut *self.tx)
        .await?;
        let complete =
            chats.len() == chat_keys.len() && chats.iter().all(|chat| chat_keys.contains_key(chat));
        if version != self.key_version + 1 || !complete {
            return Err(ErrorKind::Conflict.into());
        }
        self.key_version = version;
        sqlx::query("delete from key_wraps where account_id = $1")
            .bind(self.account)
            .execute(&mut *self.tx)
            .await?;
        for wrap in wraps {
            self.insert_wrap(wrap).await?;
        }
        for chat in chats {
            let seq = self.next_seq();
            sqlx::query("update chats set wrapped_key = $3, key_version = $4, seq = $5, updated_at = now() where account_id = $1 and id = $2")
                .bind(self.account)
                .bind(chat)
                .bind(&chat_keys[&chat])
                .bind(version)
                .bind(seq)
                .execute(&mut *self.tx)
                .await?;
        }
        Ok(())
    }

    /// Adds a wrap of the current key. The same wrap again changes nothing.
    pub async fn add_wrap(&mut self, version: i32, wrap: &KeyWrap) -> Result<()> {
        if version != self.key_version {
            return Err(ErrorKind::Conflict.into());
        }
        match self.wrap(wrap.id).await? {
            Some(stored) if stored == *wrap => Ok(()),
            Some(_) => Err(ErrorKind::Conflict.into()),
            None => self.insert_wrap(wrap).await,
        }
    }

    pub async fn remove_wrap(&mut self, version: i32, id: Uuid, secret: &[u8]) -> Result<()> {
        if version != self.key_version {
            return Err(ErrorKind::Conflict.into());
        }
        // Repeating it changes nothing.
        let Some(wrap) = self.wrap(id).await? else {
            return Ok(());
        };
        if wrap.removal_verifier != hex::encode(Sha256::digest(secret)) {
            return Err(ErrorKind::Forbidden.into());
        }
        let recoveries: i64 = sqlx::query_scalar(
            "select count(*) from key_wraps where account_id = $1 and kind = 'recovery'",
        )
        .bind(self.account)
        .fetch_one(&mut *self.tx)
        .await?;
        if wrap.kind == WrapKind::Recovery && recoveries == 1 {
            return Err(ErrorKind::Conflict.into());
        }
        sqlx::query("delete from key_wraps where account_id = $1 and id = $2")
            .bind(self.account)
            .bind(id)
            .execute(&mut *self.tx)
            .await?;
        Ok(())
    }

    async fn wrap(&mut self, id: Uuid) -> Result<Option<KeyWrap>> {
        Ok(sqlx::query_as("select id, kind, wrapped, removal_verifier from key_wraps where account_id = $1 and id = $2")
            .bind(self.account)
            .bind(id)
            .fetch_optional(&mut *self.tx)
            .await?)
    }

    async fn insert_wrap(&mut self, wrap: &KeyWrap) -> Result<()> {
        sqlx::query(
            "insert into key_wraps (account_id, id, key_version, kind, wrapped, removal_verifier) values ($1, $2, $3, $4, $5, $6)",
        )
        .bind(self.account)
        .bind(wrap.id)
        .bind(self.key_version)
        .bind(wrap.kind)
        .bind(&wrap.wrapped)
        .bind(&wrap.removal_verifier)
        .execute(&mut *self.tx)
        .await?;
        Ok(())
    }

    /// The run of this id, once dead ones have been told apart.
    pub async fn run(&mut self, id: Uuid) -> Result<Option<Run>> {
        sqlx::query("update runs set state = 'interrupted', ended_at = now() where account_id = $1 and state = 'running' and lease_until < now()")
            .bind(self.account)
            .execute(&mut *self.tx)
            .await?;
        Ok(sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "{RUN} where account_id = $1 and id = $2"
        )))
        .bind(self.account)
        .bind(id)
        .fetch_optional(&mut *self.tx)
        .await?)
    }

    /// Runs started in the last minute, and the chats of those still active.
    pub async fn run_load(&mut self) -> Result<(i64, Vec<Option<Uuid>>)> {
        let recent = sqlx::query_scalar(
            "select count(*) from runs where account_id = $1 and created_at > now() - interval '1 minute'",
        )
        .bind(self.account)
        .fetch_one(&mut *self.tx)
        .await?;
        let active = sqlx::query_scalar(
            "select chat_id from runs where account_id = $1 and state = 'running'",
        )
        .bind(self.account)
        .fetch_all(&mut *self.tx)
        .await?;
        Ok((recent, active))
    }

    pub async fn insert_run(&mut self, run: NewRun<'_>) -> Result<Run> {
        let (chat, record) = run.reply.unzip();
        Ok(sqlx::query_as(
            "insert into runs (account_id, id, chat_id, record_id, instance, state, lease_until, ended_at)
             values ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7), case when $6 = 'running' then null else now() end)
             returning id, instance, state, created_at as started_at, error, chat_id, record_id",
        )
        .bind(self.account)
        .bind(run.id)
        .bind(chat)
        .bind(record)
        .bind(run.instance)
        .bind(run.state)
        .bind(run.lease_seconds)
        .fetch_one(&mut *self.tx)
        .await?)
    }

    /// Sets the state of a run that is still running; the state it has if not.
    pub async fn set_run_state(
        &mut self,
        id: Uuid,
        state: RunState,
        error: Option<ErrorKind>,
    ) -> Result<Result<(), RunState>> {
        let updated = sqlx::query(
            "update runs set state = $3, error = $4, ended_at = case when $3 = 'running' then null else now() end
             where account_id = $1 and id = $2 and state = 'running'",
        )
        .bind(self.account)
        .bind(id)
        .bind(state)
        .bind(error.map(ErrorKind::name))
        .execute(&mut *self.tx)
        .await?;
        if updated.rows_affected() == 1 {
            return Ok(Ok(()));
        }
        let state: Option<RunState> =
            sqlx::query_scalar("select state from runs where account_id = $1 and id = $2")
                .bind(self.account)
                .bind(id)
                .fetch_optional(&mut *self.tx)
                .await?;
        // Gone with its account.
        Ok(Err(state.unwrap_or(RunState::Stopped)))
    }
}

pub fn conflict(current: Option<Record>) -> Error {
    Error {
        current: current.map(Box::new),
        ..ErrorKind::Conflict.into()
    }
}
