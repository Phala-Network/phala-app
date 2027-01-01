//! Copies of chats that anybody with their link may read.

use serde::Serialize;
use sqlx::{FromRow, PgPool};
use time::{Duration, OffsetDateTime};
use uuid::Uuid;

use super::{Writer, cost};
use crate::error::{Error, ErrorKind, Result};
use crate::shares::{EXPIRY_DAYS, LINK_LEN, LINKS, LINKS_A_DAY, SHARE_LIMIT};

/// How much later than a client's clock says the service may read its date.
const CLOCK: Duration = Duration::minutes(10);

/// What the owner sees of a link.
#[derive(Debug, Serialize, FromRow)]
pub struct Share {
    pub id: Uuid,
    pub chat_id: Uuid,
    #[serde(with = "hex::serde")]
    pub sealed_link: Vec<u8>,
    pub bytes: i32,
    #[serde(with = "time::serde::rfc3339")]
    pub created_at: OffsetDateTime,
    #[serde(with = "time::serde::rfc3339")]
    pub expires_at: OffsetDateTime,
    /// The operator took it away.
    pub removed: bool,
}

pub struct NewShare<'a> {
    pub id: Uuid,
    pub chat: Uuid,
    pub sealed_link: &'a [u8],
    pub expires_at: OffsetDateTime,
    /// Up to here the client had read the chat's changes when it made the copy.
    pub read_to: i64,
    pub ciphertext: &'a [u8],
}

/// The links of a vault that have not ended, the newest first.
pub async fn shares(pool: &PgPool, vault: Uuid) -> Result<Vec<Share>> {
    Ok(sqlx::query_as(
        "select id, chat_id, sealed_link, octet_length(ciphertext) as bytes, created_at, expires_at,
           removed_at is not null as removed
         from shares where vault_id = $1 and ended_at is null and expires_at > now()
         order by created_at desc, id",
    )
    .bind(vault)
    .fetch_all(pool)
    .await?)
}

/// What a link leads to, for whoever names it. It waits for no lock, and all that is
/// over, or never was, gets one answer. `room` is told the size before the content is
/// read, and may refuse it.
pub async fn read_share<T>(
    pool: &PgPool,
    id: Uuid,
    room: impl FnOnce(usize) -> Result<T>,
) -> Result<(Vec<u8>, T)> {
    let from = "from shares
         join chats on chats.vault_id = shares.vault_id and chats.id = chat_id
         join vaults on vaults.id = shares.vault_id
         where shares.id = $1 and ended_at is null and removed_at is null and expires_at > now()
           and chats.deleted_at is null and binned_until is null
           and (delete_at is null or delete_at > now()) and vaults.deleted_at is null";
    let size: Option<i32> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "select octet_length(ciphertext) {from}"
    )))
    .bind(id)
    .fetch_optional(pool)
    .await?;
    let room = room(size.ok_or(ErrorKind::NotFound)? as usize)?;
    let ciphertext: Option<Vec<u8>> =
        sqlx::query_scalar(sqlx::AssertSqlSafe(format!("select ciphertext {from}")))
            .bind(id)
            .fetch_optional(pool)
            .await?;
    Ok((ciphertext.ok_or(ErrorKind::NotFound)?, room))
}

/// Ends the links whose time is over. `purge_deleted` then removes what they held.
pub(super) async fn end_expired(pool: &PgPool) -> Result<()> {
    sqlx::query(
        "update shares set ended_at = now() where id in (
           select id from shares where expires_at <= now() and ended_at is null for update skip locked)",
    )
    .execute(pool)
    .await?;
    Ok(())
}

impl Writer {
    /// Makes a link to a copy. The same one again changes nothing while it works. An id
    /// is used once: its link may end in many ways, and none makes it free again.
    pub async fn create_share(&mut self, new: NewShare<'_>) -> Result<()> {
        if new.ciphertext.len() > SHARE_LIMIT {
            return Err(ErrorKind::TooLarge.into());
        }
        let now = OffsetDateTime::now_utc();
        let last = now + Duration::days(EXPIRY_DAYS) + CLOCK;
        // The settings live in the chat that has the vault's id.
        if new.sealed_link.len() != LINK_LEN
            || new.ciphertext.is_empty()
            || new.expires_at <= now
            || new.expires_at > last
            || new.chat == self.vault
        {
            return Err(ErrorKind::InvalidRequest.into());
        }
        self.require_open(new.chat).await?;
        let same: Option<bool> = sqlx::query_scalar(
            "select vault_id = $2 and chat_id = $3 and sealed_link = $4
               and ended_at is null and removed_at is null and expires_at > now()
             from shares where id = $1",
        )
        .bind(new.id)
        .bind(self.vault)
        .bind(new.chat)
        .bind(new.sealed_link)
        .fetch_optional(&mut *self.tx)
        .await?;
        match same {
            Some(true) => return Ok(()),
            Some(false) => return Err(ErrorKind::Conflict.into()),
            None => {}
        }
        self.require_unerased(new.chat, new.read_to).await?;
        let unused = sqlx::query("insert into share_ids (id) values ($1) on conflict do nothing")
            .bind(new.id)
            .execute(&mut *self.tx)
            .await?;
        if unused.rows_affected() == 0 {
            return Err(ErrorKind::Conflict.into());
        }
        let links: i64 = sqlx::query_scalar(
            "select count(*) from shares where vault_id = $1 and ended_at is null and expires_at > now()",
        )
        .bind(self.vault)
        .fetch_one(&mut *self.tx)
        .await?;
        if links >= LINKS {
            return Err(ErrorKind::StorageFull.into());
        }
        let counted = sqlx::query(
            "update vaults set
               shares_made = case when shares_made_on = (now() at time zone 'utc')::date then shares_made + 1 else 1 end,
               shares_made_on = (now() at time zone 'utc')::date
             where id = $1 and (shares_made < $2 or shares_made_on is distinct from (now() at time zone 'utc')::date)",
        )
        .bind(self.vault)
        .bind(LINKS_A_DAY)
        .execute(&mut *self.tx)
        .await?;
        if counted.rows_affected() == 0 {
            return Err(Error::from(ErrorKind::RateLimit).retry_after(60 * 60));
        }
        self.store_bytes(cost(new.ciphertext.len())).await?;
        sqlx::query(
            "insert into shares (id, vault_id, chat_id, sealed_link, expires_at, ciphertext)
             values ($1, $2, $3, $4, $5, $6)",
        )
        .bind(new.id)
        .bind(self.vault)
        .bind(new.chat)
        .bind(new.sealed_link)
        .bind(new.expires_at)
        .bind(new.ciphertext)
        .execute(&mut *self.tx)
        .await?;
        Ok(())
    }

    /// Ends one link of the vault, or all. From here on nobody gets what they lead to,
    /// and `remove_deleted` removes it. Again changes nothing.
    pub async fn end_shares(&mut self, id: Option<Uuid>) -> Result<()> {
        self.end("$2::uuid is null or id = $2", id).await
    }

    /// The same for all links to copies of a chat.
    pub(super) async fn end_shares_of(&mut self, chat: Uuid) -> Result<()> {
        self.end("chat_id = $2", Some(chat)).await
    }

    async fn end(&mut self, which: &'static str, id: Option<Uuid>) -> Result<()> {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "update shares set ended_at = now() where vault_id = $1 and ended_at is null and ({which})"
        )))
        .bind(self.vault)
        .bind(id)
        .execute(&mut *self.tx)
        .await?;
        Ok(())
    }
}
