//! The database. It holds ciphertext, sizes, times and ids, and nothing else.
//!
//! Every change to a vault goes through a `Writer`, which holds the
//! vault's row lock until it commits. So changes of one vault happen one
//! after another, on every instance, and are seen in the order of their numbers.

mod chats;
mod runs;
mod vaults;

use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

pub use chats::*;
pub use runs::*;
pub use vaults::*;

use crate::error::{ErrorKind, Result};

pub static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!();

/// The channel on which instances tell each other which vault changed.
pub const CHANGED: &str = "chat_vault_changed";

/// Removes what is kept for a time only.
pub async fn purge(pool: &PgPool) -> Result<()> {
    purge_runs(pool).await?;
    purge_vaults(pool).await?;
    purge_chats(pool).await
}

/// A transaction that holds the vault's lock.
pub struct Writer {
    tx: Transaction<'static, Postgres>,
    vault: Uuid,
    seq: i64,
    key_version: i32,
    access_verifier: Vec<u8>,
    stored_bytes: i64,
    limit_bytes: i64,
    /// Kept free for the replies being written.
    reserved_bytes: i64,
}

impl Writer {
    /// Takes the vault's lock. Runs whose lease ran out are over from here on.
    pub async fn begin(pool: &PgPool, vault: Uuid) -> Result<Self> {
        Self::lock(pool.begin().await?, vault).await
    }

    async fn lock(mut tx: Transaction<'static, Postgres>, vault: Uuid) -> Result<Self> {
        let (seq, key_version, access_verifier, stored_bytes, limit_bytes) = sqlx::query_as(
            "select seq, key_version, access_verifier, stored_bytes, limit_bytes from vaults where id = $1 for update",
        )
        .bind(vault)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(ErrorKind::NotFound)?;
        sqlx::query(
            "update runs set state = 'interrupted', ended_at = now()
             where vault_id = $1 and state = 'running' and lease_until < clock_timestamp()",
        )
        .bind(vault)
        .execute(&mut *tx)
        .await?;
        let replies: i64 = sqlx::query_scalar(
            "select count(*) from runs where vault_id = $1 and state = 'running' and chat_id is not null",
        )
        .bind(vault)
        .fetch_one(&mut *tx)
        .await?;
        Ok(Self {
            tx,
            vault,
            seq,
            key_version,
            access_verifier,
            stored_bytes,
            limit_bytes,
            reserved_bytes: replies * RECORD_LIMIT as i64,
        })
    }

    pub async fn commit(mut self) -> Result<()> {
        sqlx::query(
            "update vaults set seq = $2, key_version = $3, access_verifier = $4, stored_bytes = $5 where id = $1",
        )
        .bind(self.vault)
        .bind(self.seq)
        .bind(self.key_version)
        .bind(self.access_verifier)
        .bind(self.stored_bytes)
        .execute(&mut *self.tx)
        .await?;
        notify_changed(&mut self.tx, self.vault).await?;
        self.tx.commit().await?;
        Ok(())
    }

    fn next_seq(&mut self) -> i64 {
        self.seq += 1;
        self.seq
    }

    /// Refuses to grow a full vault.
    fn store_bytes(&mut self, change: i64) -> Result<()> {
        self.stored_bytes += change;
        if change > 0 {
            self.require_space()?;
        }
        Ok(())
    }

    fn require_space(&self) -> Result<()> {
        if self.stored_bytes + self.reserved_bytes > self.limit_bytes {
            return Err(ErrorKind::StorageFull.into());
        }
        Ok(())
    }

    /// Keeps space for a run's reply, so that what the model writes, and the
    /// user pays for, can be stored.
    pub fn reserve_reply(&mut self) -> Result<()> {
        self.reserved_bytes += RECORD_LIMIT as i64;
        self.require_space()
    }
}

/// Tells every instance once this transaction commits.
async fn notify_changed(tx: &mut Transaction<'_, Postgres>, vault: Uuid) -> Result<()> {
    sqlx::query("select pg_notify($1, $2)")
        .bind(CHANGED)
        .bind(vault.to_string())
        .execute(&mut **tx)
        .await?;
    Ok(())
}
