//! Vaults and their keys. A user may have several, and none affects another.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{FromRow, PgPool, Postgres, Transaction};
use subtle::ConstantTimeEq;
use time::OffsetDateTime;
use tokio::time::{Instant, sleep};
use uuid::Uuid;

use super::{HIDDEN, LOCK_PAUSE, LOCK_TIME, Writer, is_locked, snapshot};
use crate::access::AccessSecret;
use crate::error::{Error, ErrorKind, Result};

/// What a vault may hold. So many of a user's vaults get the first, others the
/// second, so that whoever has only a sign-in key cannot fill the database fast.
const FULL_LIMIT: i64 = 2 * 1024 * 1024 * 1024;
const SMALL_LIMIT: i64 = 64 * 1024 * 1024;
const FULL_VAULTS: i64 = 4;
/// How many vaults a user may make within the hours below. They are less than a
/// day, because a revoked sign-in key is believed for some minutes more.
const VAULTS_MADE: i64 = 3;
const VAULTS_MADE_HOURS: i32 = 23;
/// How many vaults are listed at once.
const VAULTS_PAGE: usize = 10;
/// How long nobody may have used a vault before it is deleted without its key.
const UNUSED_DAYS: i32 = 90;
/// How long the devices that had its key are told that a vault was deleted.
const DELETED_DAYS: i32 = 90;

/// What a deletion removes at a time, in well under a second.
const REMOVED_ROWS: i64 = 1000;
const REMOVED_BYTES: i64 = 16 * 1024 * 1024;

pub const WRAPS_LIMIT: usize = 64;

/// A vault that is unlocked.
#[derive(Debug, Serialize, FromRow)]
pub struct Vault {
    pub id: Uuid,
    pub key_version: i32,
    pub stored_bytes: i64,
    #[serde(skip)]
    pub limit_bytes: i64,
    /// Whether this is news: the first use today, or since a deletion was asked.
    #[serde(skip)]
    first_use: bool,
    #[serde(skip)]
    deleted: bool,
    #[serde(skip)]
    deletion_mark: Option<Vec<u8>>,
}

/// What a sign-in key alone shows of a vault.
#[derive(Debug, Serialize, FromRow)]
pub struct ListedVault {
    pub id: Uuid,
    /// Days in UTC.
    pub created_on: String,
    pub used_on: String,
    pub key_version: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deletes_on: Option<String>,
    #[sqlx(skip)]
    pub wraps: Vec<ListedWrap>,
}

#[derive(Debug, Serialize, FromRow)]
pub struct ListedWrap {
    #[serde(flatten)]
    #[sqlx(flatten)]
    pub wrap: KeyWrap,
    #[serde(with = "time::serde::rfc3339")]
    pub created_at: OffsetDateTime,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[serde(rename_all = "snake_case")]
#[sqlx(type_name = "text", rename_all = "snake_case")]
pub enum WrapKind {
    Passkey,
    Recovery,
}

#[derive(Debug, PartialEq, Serialize, Deserialize, FromRow)]
#[serde(deny_unknown_fields)]
pub struct KeyWrap {
    pub id: Uuid,
    pub kind: WrapKind,
    pub wrapped: String,
    pub removal_verifier: String,
}

/// A vault to be made, with its first key.
pub struct NewVault<'a> {
    pub id: Uuid,
    pub access_verifier: [u8; 32],
    pub wraps: &'a [KeyWrap],
    /// The vaults its maker knows of.
    pub seen: &'a [Uuid],
}

/// The user's vault that this secret opens. That one was deleted is said only if the
/// mark proves that a holder of this secret did it, because a device then deletes its
/// key: the database alone cannot bring that about.
pub async fn unlock(
    pool: &PgPool,
    issuer: &str,
    subject: &str,
    secret: &AccessSecret,
) -> Result<Vault> {
    let verifier = secret.verifier();
    let vault: Option<Vault> = sqlx::query_as(
        "select id, key_version, stored_bytes, limit_bytes,
           used_on < (now() at time zone 'utc')::date or deletion_asked_on is not null as first_use,
           deleted_at is not null as deleted, deletion_mark
         from vaults where issuer = $1 and subject = $2 and access_verifier = $3",
    )
    .bind(issuer)
    .bind(subject)
    .bind(&verifier[..])
    .fetch_optional(pool)
    .await?;
    let vault = vault.ok_or(ErrorKind::Locked)?;
    if vault.deleted {
        let mark = vault.deletion_mark.unwrap_or_default();
        if !bool::from(secret.deletion_mark(vault.id).ct_eq(&mark)) {
            return Err(ErrorKind::Locked.into());
        }
        return Err(Error {
            vault: Some(vault.id),
            ..ErrorKind::VaultDeleted.into()
        });
    }
    Ok(vault)
}

/// Opening a vault is a use of it.
pub async fn note_use(pool: &PgPool, vault: &Vault) -> Result<()> {
    if vault.first_use {
        // If the vault is busy, the next request finds the same news.
        sqlx::query(
            "update vaults set used_on = (now() at time zone 'utc')::date, deletion_asked_on = null
             where id in (select id from vaults where id = $1 for update skip locked)",
        )
        .bind(vault.id)
        .execute(pool)
        .await?;
    }
    Ok(())
}

/// A user's vaults after this one, by their ids, and whether there are more.
pub async fn vaults(
    pool: &PgPool,
    issuer: &str,
    subject: &str,
    after: Option<Uuid>,
) -> Result<(Vec<ListedVault>, bool)> {
    // So that the wraps are of the key version that is named with them.
    let mut tx = snapshot(pool).await?;
    let mut vaults: Vec<ListedVault> = sqlx::query_as(
        "select id, to_char(created_at at time zone 'utc', 'YYYY-MM-DD') as created_on,
           to_char(used_on, 'YYYY-MM-DD') as used_on, key_version,
           to_char(deletion_asked_on + $5, 'YYYY-MM-DD') as deletes_on
         from vaults where issuer = $1 and subject = $2 and deleted_at is null
           and ($3::uuid is null or id > $3) order by id limit $4",
    )
    .bind(issuer)
    .bind(subject)
    .bind(after)
    .bind(VAULTS_PAGE as i64 + 1)
    .bind(UNUSED_DAYS)
    .fetch_all(&mut *tx)
    .await?;
    let more = vaults.len() > VAULTS_PAGE;
    vaults.truncate(VAULTS_PAGE);
    for vault in &mut vaults {
        vault.wraps = sqlx::query_as(
            "select id, kind, wrapped, removal_verifier, created_at
             from key_wraps where vault_id = $1 order by created_at, id",
        )
        .bind(vault.id)
        .fetch_all(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok((vaults, more))
}

/// Makes a vault. The same one again changes nothing.
pub async fn create_vault(
    pool: &PgPool,
    issuer: &str,
    subject: &str,
    new: NewVault<'_>,
) -> Result<()> {
    if new.wraps.is_empty() {
        return Err(ErrorKind::InvalidRequest.into());
    }
    let until = Instant::now() + LOCK_TIME;
    let (mut tx, made) = loop {
        let locked = lock_person(pool, issuer, subject).await;
        if !is_locked(locked.as_ref().err(), until).await {
            break locked?;
        }
    };
    let vaults: Vec<(Uuid, Vec<u8>, i64)> = sqlx::query_as(
        "select id, access_verifier, limit_bytes from vaults where issuer = $1 and subject = $2 and deleted_at is null",
    )
    .bind(issuer)
    .bind(subject)
    .fetch_all(&mut *tx)
    .await?;
    if vaults
        .iter()
        .any(|(id, verifier, _)| *id == new.id && *verifier == new.access_verifier)
    {
        return Ok(());
    }
    if vaults.iter().any(|(id, ..)| !new.seen.contains(id)) {
        return Err(ErrorKind::Conflict.into());
    }
    if made >= VAULTS_MADE {
        return Err(Error::from(ErrorKind::RateLimit).retry_after(60 * 60));
    }
    let full = vaults.iter().filter(|(.., limit)| *limit >= FULL_LIMIT);
    let limit = if (full.count() as i64) < FULL_VAULTS {
        FULL_LIMIT
    } else {
        SMALL_LIMIT
    };
    let inserted = sqlx::query(
        "insert into vaults (id, issuer, subject, access_verifier, limit_bytes) values ($1, $2, $3, $4, $5) on conflict do nothing",
    )
    .bind(new.id)
    .bind(issuer)
    .bind(subject)
    .bind(&new.access_verifier[..])
    .bind(limit)
    .execute(&mut *tx)
    .await?;
    if inserted.rows_affected() == 0 {
        return Err(ErrorKind::Conflict.into());
    }
    sqlx::query(
        "update people set vaults_made = array(select at from unnest(vaults_made) at where at > now() - make_interval(hours => $3)) || now()
         where issuer = $1 and subject = $2",
    )
    .bind(issuer)
    .bind(subject)
    .bind(VAULTS_MADE_HOURS)
    .execute(&mut *tx)
    .await?;
    let writer = Writer::lock(tx, new.id).await?;
    let mut writer = writer.ok_or(ErrorKind::Service)?;
    for wrap in new.wraps {
        writer.insert_wrap(wrap).await?;
    }
    writer.commit().await
}

/// A user's vaults are made one after another. Returns how many were made of late.
async fn lock_person(
    pool: &PgPool,
    issuer: &str,
    subject: &str,
) -> Result<(Transaction<'static, Postgres>, i64), sqlx::Error> {
    let mut tx = pool.begin().await?;
    // An insert has no `nowait`. This is the shortest time there is.
    sqlx::query("set local lock_timeout = '1ms'")
        .execute(&mut *tx)
        .await?;
    sqlx::query("insert into people (issuer, subject) values ($1, $2) on conflict do nothing")
        .bind(issuer)
        .bind(subject)
        .execute(&mut *tx)
        .await?;
    let made = sqlx::query_scalar(
        "select (select count(*) from unnest(vaults_made) at where at > now() - make_interval(hours => $3))
         from people where issuer = $1 and subject = $2 for update",
    )
    .bind(issuer)
    .bind(subject)
    .bind(VAULTS_MADE_HOURS)
    .fetch_one(&mut *tx)
    .await?;
    // Back to the connection's own time: the commit may have to wait for another one.
    sqlx::query("set local lock_timeout to default")
        .execute(&mut *tx)
        .await?;
    Ok((tx, made))
}

/// Without its key a vault goes only after nobody used it for long. Asking again
/// changes nothing. Returns the day.
pub async fn ask_deletion(
    pool: &PgPool,
    issuer: &str,
    subject: &str,
    vault: Uuid,
) -> Result<String> {
    let until = Instant::now() + LOCK_TIME;
    loop {
        let day = sqlx::query_scalar(
            "update vaults set deletion_asked_on = coalesce(deletion_asked_on, (now() at time zone 'utc')::date)
             where id in (select id from vaults
               where id = $1 and issuer = $2 and subject = $3 and deleted_at is null for update nowait)
             returning to_char(deletion_asked_on + $4, 'YYYY-MM-DD')",
        )
        .bind(vault)
        .bind(issuer)
        .bind(subject)
        .bind(UNUSED_DAYS)
        .fetch_optional(pool)
        .await;
        if !is_locked(day.as_ref().err(), until).await {
            return day?.ok_or_else(|| ErrorKind::NotFound.into());
        }
    }
}

/// Whose key is lost, or that was made and never used.
fn unused() -> String {
    format!(
        "(deletion_asked_on + {UNUSED_DAYS} <= (now() at time zone 'utc')::date
          or (used_on < (now() at time zone 'utc')::date - 1
            and used_on = (created_at at time zone 'utc')::date
            and not exists (select from chats where vault_id = vaults.id)))"
    )
}

/// Deletes a vault: from here on it is gone for everybody, and its keys at once.
/// `remove_deleted` then removes what it held. Without the mark of a holder of its key
/// only an unused one is deleted.
pub async fn delete_vault(pool: &PgPool, vault: Uuid, mark: Option<[u8; 32]>) -> Result<()> {
    let mut writer = Writer::begin(pool, vault).await?;
    let deleted = sqlx::query(sqlx::AssertSqlSafe(format!(
        "update vaults set deleted_at = now(), deletion_mark = $2 where id = $1 and ($2 is not null or {})",
        unused()
    )))
    .bind(vault)
    .bind(mark)
    .execute(&mut *writer.tx)
    .await?;
    if deleted.rows_affected() == 0 {
        return Ok(());
    }
    // The instances of its runs find no row and stop.
    for statement in [
        "delete from runs where vault_id = $1",
        "delete from run_files where vault_id = $1",
        "delete from key_wraps where vault_id = $1",
        "delete from computers where vault_id = $1",
        "delete from push_addresses where vault_id = $1",
        "update chats set wrapped_key = null, deleted_at = coalesce(deleted_at, now()) where vault_id = $1",
    ] {
        sqlx::query(statement)
            .bind(vault)
            .execute(&mut *writer.tx)
            .await?;
    }
    writer.commit().await
}

/// What was hidden for long enough: the content of a chat, a blob, an old revision. A chat
/// without its key is one of a deleted vault, or of which something had to go early.
fn is_over(table: &str) -> String {
    let chat = format!(
        "exists (select from chats where vault_id = held.vault_id and id = held.chat_id
           and deleted_at is not null and (wrapped_key is null or deleted_at < now() - {HIDDEN}))"
    );
    match table {
        "blobs" => {
            format!("({chat} or erased and coalesce(erased_at, '-infinity') < now() - {HIDDEN})")
        }
        "old_records" => format!("({chat} or removed_at < now() - {HIDDEN})"),
        // What a link shows is in the chat too.
        "shares" => format!("({chat} or ended_at is not null)"),
        _ => chat,
    }
}
const HOLDS_CONTENT: [&str; 4] = ["blobs", "records", "old_records", "shares"];

/// Removes ended shares and what was hidden for long enough, and then all chats if the
/// vault is deleted. A little at a time, so that the vault can be used in between. It
/// counts as stored until it is gone. What is broken off is finished by the hourly upkeep.
pub async fn remove_deleted(pool: &PgPool, vault: Uuid) -> Result<()> {
    for table in HOLDS_CONTENT {
        let over = is_over(table);
        loop {
            let Some(mut writer) = Writer::begin_any(pool, vault).await? else {
                return Ok(());
            };
            let freed: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
                "with batch as (
                   select ctid as at, greatest(octet_length(ciphertext), 4096) as size
                   from {table} as held where vault_id = $1 and {over} limit $2
                 ), few as (
                   select at from (select *, sum(size) over (order by at) - size as before from batch) placed where before < $3
                 ), gone as (
                   delete from {table} as held using few where held.ctid = few.at
                   returning greatest(octet_length(ciphertext), 4096) as size
                 )
                 select coalesce(sum(size), 0)::bigint from gone"
            )))
            .bind(vault)
            .bind(REMOVED_ROWS)
            .bind(REMOVED_BYTES)
            .fetch_one(&mut *writer.tx)
            .await?;
            if freed == 0 {
                break;
            }
            writer.store_bytes(-freed).await?;
            writer.commit().await?;
            // Long enough for whoever waits for the vault to look.
            sleep(2 * LOCK_PAUSE).await;
        }
    }
    // The keys of chats whose time is over, when nothing is left that they open.
    if let Some(mut writer) = Writer::begin_any(pool, vault).await? {
        let keys: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "with over as (
               select id, octet_length(wrapped_key) as size from chats
               where vault_id = $1 and wrapped_key is not null and deleted_at < now() - {HIDDEN}
             ), gone as (
               update chats set wrapped_key = null from over where vault_id = $1 and chats.id = over.id
               returning size, wrapped_key is null as is_gone
             )
             select coalesce(sum(size) filter (where is_gone), 0)::bigint from gone"
        )))
        .bind(vault)
        .fetch_one(&mut *writer.tx)
        .await?;
        if keys > 0 {
            writer.store_bytes(-keys).await?;
            writer.commit().await?;
        }
    }
    // Its own row goes with the hourly upkeep, or stays to tell the devices that had
    // its key.
    sqlx::query(
        "delete from chats where vault_id = $1
           and exists (select from vaults where id = $1 and deleted_at is not null)",
    )
    .bind(vault)
    .execute(pool)
    .await?;
    Ok(())
}

/// Removes what was hidden for long enough, finishes deletions that broke off, and forgets the vaults of whose
/// deletion no device is told, or not any more.
pub(super) async fn purge_deleted(pool: &PgPool) -> Result<()> {
    let over = HOLDS_CONTENT.map(|table| {
        format!(
            "select vault_id from {table} as held where {}",
            is_over(table)
        )
    });
    let vaults: Vec<Uuid> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "select id from vaults where deleted_at is not null
           and exists (select from chats where vault_id = vaults.id)
         union
         select vault_id from chats where wrapped_key is not null and deleted_at < now() - {HIDDEN}
         union {}",
        over.join(" union ")
    )))
    .fetch_all(pool)
    .await?;
    for vault in vaults {
        // One that fails is tried again the next time.
        let _ = remove_deleted(pool, vault).await;
    }
    sqlx::query(
        "delete from vaults where deleted_at is not null
           and (deletion_mark is null or deleted_at < now() - make_interval(days => $1))
           and not exists (select from chats where vault_id = vaults.id)",
    )
    .bind(DELETED_DAYS)
    .execute(pool)
    .await?;
    Ok(())
}

pub(super) async fn purge_vaults(pool: &PgPool) -> Result<()> {
    let unused: Vec<Uuid> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "select id from vaults where deleted_at is null and {}",
        unused()
    )))
    .fetch_all(pool)
    .await?;
    for vault in unused {
        // One that is busy is left for the next time.
        let _ = delete_vault(pool, vault, None).await;
    }
    // Where a full-size vault is gone, the oldest smaller one takes its place.
    let growing: Vec<Uuid> = sqlx::query_scalar(
        "select id from (
           select id, limit_bytes, row_number() over (partition by issuer, subject order by limit_bytes desc, created_at, id) as place
           from vaults where deleted_at is null
         ) placed where place <= $2 and limit_bytes < $1",
    )
    .bind(FULL_LIMIT)
    .bind(FULL_VAULTS)
    .fetch_all(pool)
    .await?;
    for vault in growing {
        let Ok(mut writer) = Writer::begin(pool, vault).await else {
            continue;
        };
        sqlx::query("update vaults set limit_bytes = $2 where id = $1")
            .bind(vault)
            .bind(FULL_LIMIT)
            .execute(&mut *writer.tx)
            .await?;
        writer.commit().await?;
    }
    sqlx::query(
        "delete from people where (issuer, subject) in (
           select issuer, subject from people
           where not exists (select from unnest(vaults_made) at where at > now() - make_interval(hours => $1))
             and (searched_on is null or searched_on < (now() at time zone 'utc')::date)
             and (researched_on is null or researched_on < (now() at time zone 'utc')::date)
           for update skip locked)",
    )
    .bind(VAULTS_MADE_HOURS)
    .execute(pool)
    .await?;
    Ok(())
}

/// Counts one more search of this person today, in UTC. False if they have made
/// as many as they may.
pub async fn count_search(pool: &PgPool, person: (&str, &str), per_day: i32) -> Result<bool> {
    count(pool, person, per_day, COUNT_SEARCH).await
}

/// The same for a step of a research.
pub async fn count_research_step(
    pool: &PgPool,
    person: (&str, &str),
    per_day: i32,
) -> Result<bool> {
    count(pool, person, per_day, COUNT_RESEARCH_STEP).await
}

const COUNT_SEARCH: &str = "insert into people (issuer, subject, searches, searched_on)
         values ($1, $2, 1, (now() at time zone 'utc')::date)
         on conflict (issuer, subject) do update set searched_on = excluded.searched_on,
           searches = case when people.searched_on = excluded.searched_on then people.searches else 0 end + 1
         where people.searched_on is distinct from excluded.searched_on or people.searches < $3";
const COUNT_RESEARCH_STEP: &str = "insert into people (issuer, subject, research_steps, researched_on)
         values ($1, $2, 1, (now() at time zone 'utc')::date)
         on conflict (issuer, subject) do update set researched_on = excluded.researched_on,
           research_steps = case when people.researched_on = excluded.researched_on then people.research_steps else 0 end + 1
         where people.researched_on is distinct from excluded.researched_on or people.research_steps < $3";

async fn count(
    pool: &PgPool,
    person: (&str, &str),
    per_day: i32,
    statement: &'static str,
) -> Result<bool> {
    let until = Instant::now() + LOCK_TIME;
    loop {
        let counted = try_count(pool, person, per_day, statement).await;
        if !is_locked(counted.as_ref().err(), until).await {
            return Ok(counted?);
        }
    }
}

async fn try_count(
    pool: &PgPool,
    (issuer, subject): (&str, &str),
    per_day: i32,
    statement: &'static str,
) -> Result<bool, sqlx::Error> {
    let mut tx = pool.begin().await?;
    // An insert has no `nowait`. This is the shortest time there is.
    sqlx::query("set local lock_timeout = '1ms'")
        .execute(&mut *tx)
        .await?;
    let counted = sqlx::query(statement)
        .bind(issuer)
        .bind(subject)
        .bind(per_day)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(counted.rows_affected() > 0)
}

/// How many people have more vaults than anyone needs, and how many can make no
/// more for now. Either may be the work of somebody with a stolen sign-in key.
pub async fn unusual_people(pool: &PgPool) -> Result<(i64, i64)> {
    Ok(sqlx::query_as(
        "select (select count(*) from (select from vaults where deleted_at is null group by issuer, subject having count(*) > $1) many),
           (select count(*) from people where (select count(*) from unnest(vaults_made) at where at > now() - make_interval(hours => $2)) >= $3)",
    )
    .bind(FULL_VAULTS)
    .bind(VAULTS_MADE_HOURS)
    .bind(VAULTS_MADE)
    .fetch_one(pool)
    .await?)
}

impl Writer {
    /// Replaces the account key with every wrap and chat key.
    pub async fn rotate_key(
        &mut self,
        version: i32,
        shown: &AccessSecret,
        access_verifier: [u8; 32],
        wraps: &[KeyWrap],
        chat_keys: &HashMap<Uuid, Vec<u8>>,
    ) -> Result<()> {
        if version != self.key_version + 1 {
            return Err(ErrorKind::Conflict.into());
        }
        // Another device may have replaced it since the request was let in.
        if !shown.opens(&self.access_verifier) {
            return Err(ErrorKind::Locked.into());
        }
        if wraps.iter().all(|wrap| wrap.kind != WrapKind::Recovery) {
            return Err(ErrorKind::InvalidRequest.into());
        }
        let chats: Vec<Uuid> = sqlx::query_scalar(
            "select id from chats where vault_id = $1 and deleted_at is null order by id",
        )
        .bind(self.vault)
        .fetch_all(&mut *self.tx)
        .await?;
        // A deleted one that can be brought back needs the next key for that. A client that does
        // not know of it replaces the key all the same.
        let hidden: Vec<Uuid> = sqlx::query_scalar(
            "select id from chats where vault_id = $1 and deleted_at is not null and wrapped_key is not null order by id",
        )
        .bind(self.vault)
        .fetch_all(&mut *self.tx)
        .await?;
        let hidden: Vec<Uuid> = hidden
            .into_iter()
            .filter(|chat| chat_keys.contains_key(chat))
            .collect();
        let complete = chats.len() + hidden.len() == chat_keys.len()
            && chats.iter().all(|chat| chat_keys.contains_key(chat));
        if !complete {
            return Err(ErrorKind::Conflict.into());
        }
        self.key_version = version;
        self.access_verifier = access_verifier.into();
        let replaced: i64 = sqlx::query_scalar(
            "select (select coalesce(sum(octet_length(wrapped)), 0) from key_wraps where vault_id = $1)
                  + (select coalesce(sum(octet_length(wrapped_key)), 0) from chats where vault_id = $1 and id = any($2))",
        )
        .bind(self.vault)
        .bind([&chats[..], &hidden[..]].concat())
        .fetch_one(&mut *self.tx)
        .await?;
        // Before they are counted: what goes for want of room then goes with the key that it has.
        let chats = [chats, hidden].concat();
        let keys: Vec<&[u8]> = chats.iter().map(|chat| &chat_keys[chat][..]).collect();
        let before = self.seq;
        self.seq += chats.len() as i64;
        sqlx::query(
            "update chats set wrapped_key = new.key, key_version = $4, seq = $5 + new.place, updated_at = now()
             from unnest($2::uuid[], $3::bytea[]) with ordinality as new (id, key, place)
             where vault_id = $1 and chats.id = new.id",
        )
        .bind(self.vault)
        .bind(chats)
        .bind(keys)
        .bind(version)
        .bind(before)
        .execute(&mut *self.tx)
        .await?;
        let keys: usize = chat_keys.values().map(Vec::len).sum();
        self.store_bytes(-replaced).await?;
        self.store_bytes(keys as i64).await?;
        sqlx::query("delete from key_wraps where vault_id = $1")
            .bind(self.vault)
            .execute(&mut *self.tx)
            .await?;
        for wrap in wraps {
            self.insert_wrap(wrap).await?;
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
        // One is always left that opens the vault on a new device, and once there is
        // a recovery code, one of those.
        let replaceable: bool = sqlx::query_scalar(
            "select exists (select from key_wraps
               where vault_id = $1 and id <> $2 and (kind = 'recovery' or $3 = 'passkey'))",
        )
        .bind(self.vault)
        .bind(id)
        .bind(wrap.kind)
        .fetch_one(&mut *self.tx)
        .await?;
        if !replaceable {
            return Err(ErrorKind::Conflict.into());
        }
        self.store_bytes(-(wrap.wrapped.len() as i64)).await?;
        sqlx::query("delete from key_wraps where vault_id = $1 and id = $2")
            .bind(self.vault)
            .bind(id)
            .execute(&mut *self.tx)
            .await?;
        Ok(())
    }

    async fn wrap(&mut self, id: Uuid) -> Result<Option<KeyWrap>> {
        Ok(sqlx::query_as("select id, kind, wrapped, removal_verifier from key_wraps where vault_id = $1 and id = $2")
            .bind(self.vault)
            .bind(id)
            .fetch_optional(&mut *self.tx)
            .await?)
    }

    async fn insert_wrap(&mut self, wrap: &KeyWrap) -> Result<()> {
        let wraps: i64 = sqlx::query_scalar("select count(*) from key_wraps where vault_id = $1")
            .bind(self.vault)
            .fetch_one(&mut *self.tx)
            .await?;
        if wraps >= WRAPS_LIMIT as i64 {
            return Err(ErrorKind::TooLarge.into());
        }
        self.store_bytes(wrap.wrapped.len() as i64).await?;
        sqlx::query(
            "insert into key_wraps (vault_id, id, kind, wrapped, removal_verifier) values ($1, $2, $3, $4, $5)",
        )
        .bind(self.vault)
        .bind(wrap.id)
        .bind(wrap.kind)
        .bind(&wrap.wrapped)
        .bind(&wrap.removal_verifier)
        .execute(&mut *self.tx)
        .await?;
        Ok(())
    }
}

/// An empty vault of Alice's, for tests.
#[cfg(test)]
pub async fn a_vault(pool: &PgPool) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query("insert into vaults (id, issuer, subject, access_verifier, limit_bytes) values ($1, 'redpill', 'alice', $2, $3)")
        .bind(id)
        .bind(&id.as_bytes()[..])
        .bind(FULL_LIMIT)
        .execute(pool)
        .await
        .unwrap();
    id
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{ChangesFilter, Database, changes, purge, read_blob};

    fn a_wrap() -> KeyWrap {
        KeyWrap {
            id: Uuid::new_v4(),
            kind: WrapKind::Recovery,
            wrapped: String::new(),
            removal_verifier: String::new(),
        }
    }

    #[sqlx::test]
    async fn who_waits_for_a_person_or_a_vault_holds_no_connection(pool: PgPool) {
        let person = ("redpill", "alice");
        assert!(count_search(&pool, person, 2).await.unwrap());
        let vault = a_vault(&pool).await;
        let mut busy = pool.begin().await.unwrap();
        sqlx::query("select from people, vaults for update")
            .execute(&mut *busy)
            .await
            .unwrap();
        let options = (*pool.connect_options()).clone();
        let one = sqlx::postgres::PgPoolOptions::new().max_connections(1);
        let one = one.connect_with(options).await.unwrap();
        let count = count_search(&one, person, 2);
        let wraps = [a_wrap()];
        let new = NewVault {
            id: Uuid::new_v4(),
            access_verifier: [1; 32],
            wraps: &wraps,
            seen: &[vault],
        };
        let make = create_vault(&one, "redpill", "alice", new);
        let ask = ask_deletion(&one, "redpill", "alice", vault);
        let other = async {
            // Whoever kept the connection would keep it until the rows are free.
            for _ in 0..5 {
                sqlx::query("select").execute(&one).await.unwrap();
                sleep(LOCK_PAUSE).await;
            }
            busy.commit().await.unwrap();
        };
        let (counted, made, asked, ()) = tokio::join!(count, make, ask, other);
        assert!(counted.unwrap() && made.is_ok() && asked.is_ok());
        assert!(!count_search(&pool, person, 2).await.unwrap());
    }

    /// Postgres lets one transaction at a time commit that tells others of it.
    #[sqlx::test]
    async fn vaults_are_made_while_others_commit(pool: PgPool) {
        let options = (*pool.connect_options()).clone();
        let many = sqlx::postgres::PgPoolOptions::new().max_connections(10);
        let many = many.connect_with(options).await.unwrap();
        let mut others = tokio::task::JoinSet::new();
        for _ in 0..9 {
            let (pool, vault) = (many.clone(), a_vault(&many).await);
            others.spawn(async move {
                loop {
                    let writer = Writer::begin(&pool, vault).await.unwrap();
                    writer.commit().await.unwrap();
                }
            });
        }
        for number in 0..200 {
            let wraps = [a_wrap()];
            let new = NewVault {
                id: Uuid::new_v4(),
                access_verifier: [1; 32],
                wraps: &wraps,
                seen: &[],
            };
            let person = format!("person-{number}");
            create_vault(&many, "redpill", &person, new).await.unwrap();
        }
        assert!(others.try_join_next().is_none());
    }

    #[sqlx::test]
    async fn only_unused_vaults_go(pool: PgPool) {
        let vault = async |created: i32, used: i32, asked: Option<i32>, chat: bool| {
            let id = a_vault(&pool).await;
            sqlx::query(
                "update vaults set created_at = now() - make_interval(days => $2),
                   used_on = (now() at time zone 'utc')::date - $3,
                   deletion_asked_on = (now() at time zone 'utc')::date - $4 where id = $1",
            )
            .bind(id)
            .bind(created)
            .bind(used)
            .bind(asked)
            .execute(&pool)
            .await
            .unwrap();
            if chat {
                let mut writer = Writer::begin(&pool, id).await.unwrap();
                writer.create_chat(id, &[1], 1).await.unwrap();
                writer.commit().await.unwrap();
            }
            id
        };
        let kept = [
            vault(1, 1, None, false).await,
            vault(9, 8, None, false).await,
            vault(900, 900, None, true).await,
            vault(900, 89, Some(89), true).await,
        ];
        let gone = [
            vault(2, 2, None, false).await,
            vault(900, 91, Some(90), true).await,
        ];
        purge(&pool).await.unwrap();
        let ids = async |what: &str| -> Vec<Uuid> {
            let ids = sqlx::query_scalar(sqlx::AssertSqlSafe(format!("select {what}")));
            ids.fetch_all(&pool).await.unwrap()
        };
        let left = ids("id from vaults where deleted_at is null").await;
        assert!(left.len() == 4 && kept.iter().all(|id| left.contains(id)));

        assert!(!gone.iter().any(|id| left.contains(id)));

        // Of one that its owner deleted, the row stays for 90 days.
        delete_vault(&pool, kept[3], Some([1; 32])).await.unwrap();
        for (age, rows) in [(89, 4), (91, 3)] {
            sqlx::query(
                "update vaults set deleted_at = now() - make_interval(days => $2) where id = $1",
            )
            .bind(kept[3])
            .bind(age)
            .execute(&pool)
            .await
            .unwrap();
            purge(&pool).await.unwrap();
            assert_eq!(ids("id from vaults").await.len(), rows);
            assert_eq!(ids("vault_id from chats").await, [kept[2]]);
        }
    }

    #[sqlx::test]
    async fn a_large_deletion_leaves_the_vault_usable_and_may_break_off(pool: PgPool) {
        let vault = a_vault(&pool).await;
        let (gone, stays) = (Uuid::now_v7(), Uuid::now_v7());
        let mut writer = Writer::begin(&pool, vault).await.unwrap();
        for chat in [gone, stays] {
            writer.create_chat(chat, b"wrapped", 1).await.unwrap();
        }
        let blob = Uuid::now_v7();
        writer.write_blob(gone, blob, &[1; 5000]).await.unwrap();
        writer.write_record(stays, blob, 1, b"stays").await.unwrap();
        writer.commit().await.unwrap();
        sqlx::query("insert into records (vault_id, chat_id, id, revision, seq, ciphertext) select $1, $2, gen_random_uuid(), 1, 9, 'x' from generate_series(1, 5000)")
            .bind(vault)
            .bind(gone)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("update vaults set stored_bytes = stored_bytes + 5000 * 4096")
            .execute(&pool)
            .await
            .unwrap();
        let mut writer = Writer::begin(&pool, vault).await.unwrap();
        writer.delete_chat(gone).await.unwrap();
        writer.commit().await.unwrap();

        // Nobody sees any of it from now on.
        let any = |_| Ok(());
        assert!(read_blob(&pool, vault, gone, blob, any).await.is_err());
        let changes = changes(&pool, vault, 0, ChangesFilter::default(), any);
        assert_eq!(changes.await.unwrap().records.len(), 1);

        let left = async || -> i64 {
            let count = sqlx::query_scalar("select count(*) from records");
            count.fetch_one(&pool).await.unwrap()
        };
        // It stays for a while.
        remove_deleted(&pool, vault).await.unwrap();
        assert_eq!(left().await, 5001);
        sqlx::query("update chats set deleted_at = deleted_at - interval '8 days'")
            .execute(&pool)
            .await
            .unwrap();
        let removing = tokio::spawn({
            let pool = pool.clone();
            async move { remove_deleted(&pool, vault).await }
        });
        while left().await == 5001 {
            tokio::task::yield_now().await;
        }
        let writer = Writer::begin(&pool, vault).await.unwrap();
        removing.abort();
        assert!(removing.await.unwrap_err().is_cancelled());
        assert!((2..5001).contains(&left().await), "{}", left().await);
        drop(writer);
        purge(&pool).await.unwrap();
        assert_eq!(left().await, 1);
        let stored: i64 = sqlx::query_scalar("select stored_bytes from vaults")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(stored, 7 + 4096);
    }

    #[sqlx::test]
    async fn upkeep_keeps_nobody_waiting_for_a_busy_vault(pool: PgPool) {
        let mut vaults = Vec::new();
        for _ in 0..5 {
            let vault = a_vault(&pool).await;
            // Something of every kind that the upkeep changes: an old marker, a
            // chat whose date has come, an old run, a person, a vault that should grow.
            for statement in [
                "insert into chats (vault_id, id, key_version, seq, deleted_at) values ($1, $1, 1, 5, now() - interval '91 days')",
                "insert into chats (vault_id, id, wrapped_key, key_version, seq, binned_until) values ($1, gen_random_uuid(), 'x', 1, 4, now())",
                "insert into runs (vault_id, id, kind, instance, state, lease_until, created_at) values ($1, $1, 'reply', 'here', 'done', now(), now() - interval '3 days')",
                "insert into people (issuer, subject) values ('redpill', $1::text)",
            ] {
                sqlx::query(statement)
                    .bind(vault)
                    .execute(&pool)
                    .await
                    .unwrap();
            }
            sqlx::query("update vaults set subject = id::text, limit_bytes = $2 where id = $1")
                .bind(vault)
                .bind(SMALL_LIMIT)
                .execute(&pool)
                .await
                .unwrap();
            vaults.push(vault);
        }
        // Whichever comes first or last, it is neither.
        vaults.sort_unstable();
        let busy = vaults.remove(2);
        let mut lock = pool.begin().await.unwrap();
        for table in [
            "vaults where id = $1",
            "runs where vault_id = $1",
            "people where subject = $1::text",
        ] {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "select from {table} for update"
            )))
            .bind(busy)
            .execute(&mut *lock)
            .await
            .unwrap();
        }
        // All of this ends while the lock is held. What waited for it would fail.
        let database = Database::new((*pool.connect_options()).clone(), None);
        let upkeep = tokio::spawn(async move { purge(&database.upkeep).await });
        while !upkeep.is_finished() {
            for &vault in &vaults {
                Writer::begin(&database.requests, vault).await.unwrap();
            }
        }
        upkeep.await.unwrap().unwrap();
        let count = async |what: &str| -> i64 {
            let count =
                sqlx::query_scalar(sqlx::AssertSqlSafe(format!("select count(*) from {what}")));
            count.fetch_one(&pool).await.unwrap()
        };
        for what in [
            "chats where deleted_at is null",
            "chats where deleted_at < now() - interval '1 day'",
            "runs",
            "people",
        ] {
            assert_eq!(count(what).await, 1, "{what}");
        }
        assert_eq!(count("vaults where limit_bytes < 2147483648").await, 1);
        assert_eq!(count("vaults where purged_seq = 5").await, 4);
    }

    #[sqlx::test]
    async fn a_small_vault_grows_when_a_large_one_is_gone(pool: PgPool) {
        let mut made = Vec::new();
        for _ in 0..12 {
            made.push(a_vault(&pool).await);
        }
        let mut listed = Vec::new();
        loop {
            let after = listed.last().copied();
            let (page, more) = vaults(&pool, "redpill", "alice", after).await.unwrap();
            assert_eq!(page.len(), if more { 10 } else { 2 });
            listed.extend(page.into_iter().map(|vault| vault.id));
            if !more {
                break;
            }
        }
        let mut by_id = made.clone();
        by_id.sort_unstable();
        assert_eq!(listed, by_id);
        // The rest is found although the last one listed is gone.
        let after = Some(Uuid::max());
        let rest = vaults(&pool, "redpill", "alice", after).await.unwrap();
        assert!(rest.0.is_empty() && !rest.1);
        assert_eq!(unusual_people(&pool).await.unwrap(), (1, 0));

        sqlx::query("update vaults set limit_bytes = $1 where id <> all($2)")
            .bind(SMALL_LIMIT)
            .bind(&made[1..4])
            .execute(&pool)
            .await
            .unwrap();
        delete_vault(&pool, made[2], Some([1; 32])).await.unwrap();
        purge_vaults(&pool).await.unwrap();
        let large: Vec<Uuid> = sqlx::query_scalar(
            "select id from vaults where limit_bytes = $1 and deleted_at is null order by created_at, id",
        )
        .bind(FULL_LIMIT)
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(large, [made[0], made[1], made[3], made[4]]);
    }
}
