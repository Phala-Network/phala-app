//! The database. It holds ciphertext, sizes, times and ids, and nothing else.
//!
//! Every change to a vault goes through a `Writer`, which holds the
//! vault's row lock until it commits. So changes of one vault happen one
//! after another, on every instance, and are seen in the order of their numbers.

mod chats;
mod deletion;
mod runs;
mod vaults;

use std::time::Duration;

use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

pub use chats::*;
pub use deletion::*;
pub use runs::*;
pub use vaults::*;

use crate::error::{ErrorKind, Result};

pub static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!();

/// The channel on which instances tell each other which vault changed.
pub const CHANGED: &str = "chat_vault_changed";

/// The connections, apart by what they are for, so that nothing waits for what is
/// less urgent.
pub struct Database {
    pub requests: PgPool,
    /// Saves replies.
    pub runs: PgPool,
    /// Keeps the leases of runs, and listens. If these had to wait, replies that
    /// are being written would be lost.
    pub leases: PgPool,
    /// Prepares the tables and removes what is old, and takes its time.
    pub upkeep: PgPool,
}

impl Database {
    pub fn new(options: PgConnectOptions) -> Self {
        // Whoever keeps others from a row or a connection does so for a short time.
        let hurried = options
            .clone()
            .options([("lock_timeout", "5s"), ("transaction_timeout", "30s")]);
        let pool = |connections, options| {
            PgPoolOptions::new()
                .max_connections(connections)
                .acquire_timeout(Duration::from_secs(5))
                .connect_lazy_with(options)
        };
        Self {
            requests: pool(20, hurried.clone()),
            runs: pool(8, hurried.clone()),
            leases: pool(3, hurried),
            upkeep: pool(1, options),
        }
    }
}

/// A deletion may take longer than anything else: half a minute for each GB.
async fn take_time(tx: &mut Transaction<'_, Postgres>) -> Result<()> {
    // Only one that is off can be set anew within a transaction.
    for time in ["0", "10min"] {
        sqlx::query("select set_config('transaction_timeout', $1, true)")
            .bind(time)
            .execute(&mut **tx)
            .await?;
    }
    Ok(())
}

/// What stored bytes count, so that many small ones do not fill the disk.
pub fn cost(bytes: usize) -> i64 {
    bytes.max(4096) as i64
}

/// Removes what is kept for a time only.
pub async fn purge(pool: &PgPool) -> Result<()> {
    purge_runs(pool).await?;
    purge_vaults(pool).await?;
    purge_chats(pool).await?;
    // Last, because it may take long.
    delete_due(pool).await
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

#[cfg(test)]
mod tests {
    use super::*;

    #[sqlx::test(migrations = false)]
    async fn requests_are_hurried_and_upkeep_is_not(pool: PgPool) {
        let options = (*pool.connect_options()).clone();
        let database = Database::new(options.options([("transaction_timeout", "1min")]));
        for (pool, time) in [(&database.requests, "30s"), (&database.upkeep, "1min")] {
            let set: String = sqlx::query_scalar("show transaction_timeout")
                .fetch_one(pool)
                .await
                .unwrap();
            assert_eq!(set, time);
        }
    }

    #[sqlx::test]
    async fn a_deletion_may_take_long(pool: PgPool) {
        let hurried = PgPoolOptions::new().connect_lazy_with(
            (*pool.connect_options())
                .clone()
                .options([("transaction_timeout", "300ms")]),
        );
        let (vault, chat) = (a_vault(&pool).await, Uuid::now_v7());
        let mut writer = Writer::begin(&pool, vault).await.unwrap();
        writer.create_chat(chat, b"wrapped", 1).await.unwrap();
        writer.commit().await.unwrap();
        for statement in [
            "create function pause() returns trigger language plpgsql as
             $$ begin perform pg_sleep(0.6); return coalesce(new, old); end $$",
            "create trigger pause before insert or update on chats for each row execute function pause()",
            "create trigger pause before delete on vaults for each row execute function pause()",
        ] {
            sqlx::query(statement).execute(&pool).await.unwrap();
        }
        let mut writer = Writer::begin(&hurried, vault).await.unwrap();
        let slow = writer.create_chat(Uuid::now_v7(), b"wrapped", 1).await;
        assert_eq!(slow.unwrap_err().kind, ErrorKind::Service);
        let mut writer = Writer::begin(&hurried, vault).await.unwrap();
        writer.delete_chat(chat).await.unwrap();
        writer.commit().await.unwrap();
        delete_vault(&hurried, vault).await.unwrap();
    }
}
