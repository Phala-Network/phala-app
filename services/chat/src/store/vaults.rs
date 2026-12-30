//! Vaults and their keys. A user may have several, and none affects another.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use super::{Writer, notify_changed, take_time};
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
    pub wraps: Vec<KeyWrap>,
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

/// A vault to be made, with its first key.
pub struct NewVault<'a> {
    pub id: Uuid,
    pub access_verifier: [u8; 32],
    pub wraps: &'a [KeyWrap],
    /// The vaults its maker knows of.
    pub seen: &'a [Uuid],
}

/// The user's vault that this secret opens.
pub async fn unlock(
    pool: &PgPool,
    issuer: &str,
    subject: &str,
    secret: &AccessSecret,
) -> Result<Vault> {
    let verifier = secret.verifier();
    let vault: Option<Vault> = sqlx::query_as(
        "select id, key_version, stored_bytes, limit_bytes,
           used_on < (now() at time zone 'utc')::date or deletion_asked_on is not null as first_use
         from vaults where issuer = $1 and subject = $2 and access_verifier = $3",
    )
    .bind(issuer)
    .bind(subject)
    .bind(&verifier[..])
    .fetch_optional(pool)
    .await?;
    vault.ok_or_else(|| ErrorKind::Locked.into())
}

/// Opening a vault is a use of it.
pub async fn note_use(pool: &PgPool, vault: &Vault) -> Result<()> {
    if vault.first_use {
        sqlx::query(
            "update vaults set used_on = (now() at time zone 'utc')::date, deletion_asked_on = null where id = $1",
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
    let mut tx = pool.begin().await?;
    // So that the wraps are of the key version that is named with them.
    sqlx::query("set transaction isolation level repeatable read, read only")
        .execute(&mut *tx)
        .await?;
    let mut vaults: Vec<ListedVault> = sqlx::query_as(
        "select id, to_char(created_at at time zone 'utc', 'YYYY-MM-DD') as created_on,
           to_char(used_on, 'YYYY-MM-DD') as used_on, key_version,
           to_char(deletion_asked_on + $5, 'YYYY-MM-DD') as deletes_on
         from vaults where issuer = $1 and subject = $2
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
            "select id, kind, wrapped, removal_verifier from key_wraps where vault_id = $1 order by created_at, id",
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
    require_recovery(new.wraps)?;
    let mut tx = pool.begin().await?;
    sqlx::query("insert into people (issuer, subject) values ($1, $2) on conflict do nothing")
        .bind(issuer)
        .bind(subject)
        .execute(&mut *tx)
        .await?;
    // A user's vaults are made one after another.
    let made: i64 = sqlx::query_scalar(
        "select (select count(*) from unnest(vaults_made) at where at > now() - make_interval(hours => $3))
         from people where issuer = $1 and subject = $2 for update",
    )
    .bind(issuer)
    .bind(subject)
    .bind(VAULTS_MADE_HOURS)
    .fetch_one(&mut *tx)
    .await?;
    let vaults: Vec<(Uuid, Vec<u8>, i64)> = sqlx::query_as(
        "select id, access_verifier, limit_bytes from vaults where issuer = $1 and subject = $2",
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
    let mut writer = Writer::lock(tx, new.id).await?;
    for wrap in new.wraps {
        writer.insert_wrap(wrap).await?;
    }
    writer.commit().await
}

/// Without its key a vault goes only after nobody used it for long. Asking again
/// changes nothing. Returns the day.
pub async fn ask_deletion(
    pool: &PgPool,
    issuer: &str,
    subject: &str,
    vault: Uuid,
) -> Result<String> {
    let day = sqlx::query_scalar(
        "update vaults set deletion_asked_on = coalesce(deletion_asked_on, (now() at time zone 'utc')::date)
         where id = $1 and issuer = $2 and subject = $3
         returning to_char(deletion_asked_on + $4, 'YYYY-MM-DD')",
    )
    .bind(vault)
    .bind(issuer)
    .bind(subject)
    .bind(UNUSED_DAYS)
    .fetch_optional(pool)
    .await?;
    day.ok_or_else(|| ErrorKind::NotFound.into())
}

pub async fn delete_vault(pool: &PgPool, vault: Uuid) -> Result<()> {
    let mut tx = pool.begin().await?;
    take_time(&mut tx).await?;
    // Its runs go with it: their instances are told, find no row and stop.
    sqlx::query("delete from vaults where id = $1")
        .bind(vault)
        .execute(&mut *tx)
        .await?;
    notify_changed(&mut tx, vault).await?;
    tx.commit().await?;
    Ok(())
}

pub(super) async fn purge_vaults(pool: &PgPool) -> Result<()> {
    // Those whose key is lost, and those that were made and never used.
    sqlx::query(
        "delete from vaults where deletion_asked_on + $1 <= (now() at time zone 'utc')::date
           or (used_on < (now() at time zone 'utc')::date - 1
             and used_on = (created_at at time zone 'utc')::date
             and not exists (select from chats where vault_id = vaults.id))",
    )
    .bind(UNUSED_DAYS)
    .execute(pool)
    .await?;
    // Where a full-size vault is gone, the oldest smaller one takes its place.
    sqlx::query(
        "update vaults set limit_bytes = $1 from (
           select id, row_number() over (partition by issuer, subject order by limit_bytes desc, created_at, id) as place from vaults
         ) placed where placed.id = vaults.id and place <= $2 and limit_bytes < $1",
    )
    .bind(FULL_LIMIT)
    .bind(FULL_VAULTS)
    .execute(pool)
    .await?;
    sqlx::query(
        "delete from people where not exists (select from unnest(vaults_made) at where at > now() - make_interval(hours => $1))",
    )
    .bind(VAULTS_MADE_HOURS)
    .execute(pool)
    .await?;
    Ok(())
}

/// How many people have more vaults than anyone needs, and how many can make no
/// more for now. Either may be the work of somebody with a stolen sign-in key.
pub async fn unusual_people(pool: &PgPool) -> Result<(i64, i64)> {
    Ok(sqlx::query_as(
        "select (select count(*) from (select from vaults group by issuer, subject having count(*) > $1) many),
           (select count(*) from people where (select count(*) from unnest(vaults_made) at where at > now() - make_interval(hours => $2)) >= $3)",
    )
    .bind(FULL_VAULTS)
    .bind(VAULTS_MADE_HOURS)
    .bind(VAULTS_MADE)
    .fetch_one(pool)
    .await?)
}

fn require_recovery(wraps: &[KeyWrap]) -> Result<()> {
    if wraps.iter().any(|wrap| wrap.kind == WrapKind::Recovery) {
        Ok(())
    } else {
        Err(ErrorKind::InvalidRequest.into())
    }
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
        require_recovery(wraps)?;
        let chats: Vec<Uuid> = sqlx::query_scalar(
            "select id from chats where vault_id = $1 and deleted_at is null order by id",
        )
        .bind(self.vault)
        .fetch_all(&mut *self.tx)
        .await?;
        let complete =
            chats.len() == chat_keys.len() && chats.iter().all(|chat| chat_keys.contains_key(chat));
        if !complete {
            return Err(ErrorKind::Conflict.into());
        }
        self.key_version = version;
        self.access_verifier = access_verifier.into();
        let replaced: i64 = sqlx::query_scalar(
            "select (select coalesce(sum(octet_length(wrapped)), 0) from key_wraps where vault_id = $1)
                  + (select coalesce(sum(octet_length(wrapped_key)), 0) from chats where vault_id = $1)",
        )
        .bind(self.vault)
        .fetch_one(&mut *self.tx)
        .await?;
        let keys: usize = chat_keys.values().map(Vec::len).sum();
        self.store_bytes(-replaced)?;
        self.store_bytes(keys as i64)?;
        sqlx::query("delete from key_wraps where vault_id = $1")
            .bind(self.vault)
            .execute(&mut *self.tx)
            .await?;
        for wrap in wraps {
            self.insert_wrap(wrap).await?;
        }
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
            "select count(*) from key_wraps where vault_id = $1 and kind = 'recovery'",
        )
        .bind(self.vault)
        .fetch_one(&mut *self.tx)
        .await?;
        if wrap.kind == WrapKind::Recovery && recoveries == 1 {
            return Err(ErrorKind::Conflict.into());
        }
        self.store_bytes(-(wrap.wrapped.len() as i64))?;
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
        self.store_bytes(wrap.wrapped.len() as i64)?;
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
        purge_vaults(&pool).await.unwrap();
        let left: Vec<Uuid> = sqlx::query_scalar("select id from vaults order by id")
            .fetch_all(&pool)
            .await
            .unwrap();
        assert!(kept.iter().all(|id| left.contains(id)));
        assert!(!gone.iter().any(|id| left.contains(id)));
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
        delete_vault(&pool, made[2]).await.unwrap();
        purge_vaults(&pool).await.unwrap();
        let large: Vec<Uuid> = sqlx::query_scalar(
            "select id from vaults where limit_bytes = $1 order by created_at, id",
        )
        .bind(FULL_LIMIT)
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(large, [made[0], made[1], made[3], made[4]]);
    }
}
