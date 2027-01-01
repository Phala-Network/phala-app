//! The database. It holds ciphertext, sizes, times and ids, and nothing else.
//!
//! Every change to a vault goes through a `Writer`, which holds the
//! vault's row lock until it commits. So changes of one vault happen one
//! after another, on every instance, and are seen in the order of their numbers.
//!
//! No vault waits for another. A transaction locks one vault, and whoever waits for
//! it does so without a connection. A statement that changes rows of several vaults
//! passes over those that are locked.

mod chats;
mod computers;
mod deletion;
mod runs;
mod shares;
mod vaults;

use std::time::Duration;

use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{PgConnection, PgPool, Postgres, Transaction};
use tokio::time::{Instant, sleep};
use uuid::Uuid;

pub use chats::*;
pub use computers::*;
pub use deletion::*;
pub use runs::*;
pub use shares::*;
pub use vaults::*;

use crate::error::{ErrorKind, Result};

pub static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!();

/// The channel on which instances tell each other which vault changed.
pub const CHANGED: &str = "chat_vault_changed";

/// How long to wait for a vault that somebody else changes, and how often to look.
const LOCK_TIME: Duration = Duration::from_secs(5);
const LOCK_PAUSE: Duration = Duration::from_millis(20);
/// What Postgres says of a row that is locked.
const LOCKED: &str = "55P03";

/// The connections, apart by what they are for, so that nothing waits for what is
/// less urgent.
pub struct Database {
    pub requests: PgPool,
    /// Reads shared copies for strangers, who keep nobody else waiting.
    pub readers: PgPool,
    /// Saves replies.
    pub runs: PgPool,
    /// Keeps the leases of runs, and listens. If these had to wait, replies that
    /// are being written would be lost.
    pub leases: PgPool,
    /// Prepares the tables and removes what is old.
    pub upkeep: PgPool,
}

impl Database {
    /// With `two_machines` a connection is used only if an answered commit is on a second
    /// machine too. Ours are set up so; this is for the day on which they are not.
    pub fn new(options: PgConnectOptions, two_machines: bool) -> Self {
        // Whoever keeps others from a row or a connection does so for a short time.
        let options = options.options([("lock_timeout", "5s")]);
        let hurried = options.clone().options([("transaction_timeout", "30s")]);
        let pool = |connections, options| {
            PgPoolOptions::new()
                .max_connections(connections)
                .acquire_timeout(Duration::from_secs(5))
                .after_connect(move |connection, _| {
                    Box::pin(async move {
                        if two_machines {
                            waits_for_another(connection).await?;
                        }
                        Ok(())
                    })
                })
                .connect_lazy_with(options)
        };
        Self {
            requests: pool(17, hurried.clone()),
            readers: pool(3, hurried.clone()),
            runs: pool(8, hurried.clone()),
            leases: pool(3, hurried),
            // It prepares the tables too, which may take long.
            upkeep: pool(1, options),
        }
    }
}

async fn waits_for_another(connection: &mut PgConnection) -> Result<(), sqlx::Error> {
    let waits: bool = sqlx::query_scalar(
        "select current_setting('synchronous_standby_names') <> ''
            and current_setting('synchronous_commit') in ('on', 'remote_apply')",
    )
    .fetch_one(connection)
    .await?;
    if !waits {
        tracing::error!("the database answers before a second machine has what it saved");
        return Err(sqlx::Error::Configuration("one machine alone".into()));
    }
    Ok(())
}

/// What stored bytes count, so that many small ones do not fill the disk.
pub fn cost(bytes: usize) -> i64 {
    bytes.max(4096) as i64
}

/// For an answer that takes several queries: they all see the database at one moment.
/// It keeps no writer waiting.
async fn snapshot(pool: &PgPool) -> Result<Transaction<'static, Postgres>, sqlx::Error> {
    pool.begin_with("begin isolation level repeatable read, read only")
        .await
}

/// Removes what is kept for a time only.
pub async fn purge(pool: &PgPool) -> Result<()> {
    purge_runs(pool).await?;
    purge_vaults(pool).await?;
    purge_chats(pool).await?;
    delete_due(pool).await?;
    end_expired(pool).await?;
    // Last, because it may take long.
    purge_deleted(pool).await
}

/// Whether to try again, after a pause, because somebody else holds the lock. The
/// attempt must have given its connection back.
async fn is_locked(error: Option<&sqlx::Error>, until: Instant) -> bool {
    let code = error.and_then(|error| error.as_database_error()?.code());
    let locked = code.as_deref() == Some(LOCKED) && Instant::now() < until;
    if locked {
        sleep(LOCK_PAUSE).await;
    }
    locked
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
    deleted: bool,
    /// Kept free for the replies being written.
    reserved_bytes: i64,
}

impl Writer {
    /// Takes the vault's lock. Runs whose lease ran out are over from here on.
    pub async fn begin(pool: &PgPool, vault: Uuid) -> Result<Self> {
        match Self::begin_any(pool, vault).await? {
            Some(writer) if !writer.deleted => Ok(writer),
            _ => Err(ErrorKind::NotFound.into()),
        }
    }

    /// The same for a vault that may be deleted; none if nothing is left of it.
    async fn begin_any(pool: &PgPool, vault: Uuid) -> Result<Option<Self>> {
        let until = Instant::now() + LOCK_TIME;
        loop {
            let writer = Self::lock(pool.begin().await?, vault).await;
            if !is_locked(writer.as_ref().err(), until).await {
                return Ok(writer?);
            }
        }
    }

    async fn lock(
        mut tx: Transaction<'static, Postgres>,
        vault: Uuid,
    ) -> Result<Option<Self>, sqlx::Error> {
        let row = sqlx::query_as(
            "select seq, key_version, access_verifier, stored_bytes, limit_bytes, deleted_at is not null
             from vaults where id = $1 for update nowait",
        )
        .bind(vault)
        .fetch_optional(&mut *tx)
        .await?;
        let Some((seq, key_version, access_verifier, stored_bytes, limit_bytes, deleted)) = row
        else {
            return Ok(None);
        };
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
        Ok(Some(Self {
            tx,
            vault,
            seq,
            key_version,
            access_verifier,
            stored_bytes,
            limit_bytes,
            deleted,
            reserved_bytes: replies * RECORD_LIMIT as i64,
        }))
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
        // Every instance is told once this commits.
        sqlx::query("select pg_notify($1, $2)")
            .bind(CHANGED)
            .bind(self.vault.to_string())
            .execute(&mut *self.tx)
            .await?;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[sqlx::test(migrations = false)]
    async fn requests_are_hurried_and_upkeep_is_not(pool: PgPool) {
        let options = (*pool.connect_options()).clone();
        let database = Database::new(options.options([("transaction_timeout", "1min")]), false);
        for (pool, time) in [(&database.requests, "30s"), (&database.upkeep, "1min")] {
            let set: String = sqlx::query_scalar("show transaction_timeout")
                .fetch_one(pool)
                .await
                .unwrap();
            assert_eq!(set, time);
        }
    }

    /// Twice, and each time with what the first upkeep does to dates that lie back.
    #[sqlx::test]
    async fn a_restore_deletes_nothing_and_every_client_reads_on(pool: PgPool) {
        let [used, wished, empty] = [
            a_vault(&pool).await,
            a_vault(&pool).await,
            a_vault(&pool).await,
        ];
        let [plain, dated, binned] = [(); 3].map(|()| Uuid::now_v7());
        let mut writer = Writer::begin(&pool, used).await.unwrap();
        for chat in [plain, dated, binned] {
            writer.create_chat(chat, b"wrapped", 1).await.unwrap();
        }
        writer.commit().await.unwrap();
        let read = async |after: i64| {
            let filter = ChangesFilter::default();
            changes(&pool, used, after, filter, |_| Ok(())).await
        };
        let mut cursor = 100;
        for _ in 0..2 {
            // A link that was ended after that moment works again.
            let link = Uuid::new_v4();
            let copy = || NewShare {
                id: link,
                chat: plain,
                sealed_link: &[0; crate::shares::LINK_LEN],
                expires_at: time::OffsetDateTime::now_utc() + time::Duration::DAY,
                read_to: cursor,
                ciphertext: b"copy",
            };
            let mut writer = Writer::begin(&pool, used).await.unwrap();
            writer.create_share(copy()).await.unwrap();
            writer.commit().await.unwrap();
            assert!(read_share(&pool, link, |_| Ok(())).await.is_ok());

            // As it was then: a wish that was withdrawn later, a vault not used yet,
            // dates that were moved on since, a lower number, an instance that drained.
            sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
                "update vaults set seq = 50, purged_seq = 0;
                 update vaults set deletion_asked_on = current_date - 95, used_on = current_date - 95 where id = '{wished}';
                 update vaults set created_at = now() - interval '5 days', used_on = (now() at time zone 'utc')::date - 5 where id = '{empty}';
                 update chats set delete_at = now() - interval '1 day' where id = '{dated}';
                 update chats set binned_until = now() - interval '1 day' where id = '{binned}';
                 insert into draining (instance) values ('here');"
            )))
            .execute(&pool)
            .await
            .unwrap();
            sqlx::raw_sql(include_str!("../deploy/after-restore.sql"))
                .execute(&pool)
                .await
                .unwrap();
            purge(&pool).await.unwrap();

            let left: (i64, i64, i64) = sqlx::query_as(
                "select (select count(*) from vaults where deleted_at is null),
                   (select count(*) from chats where deleted_at is null
                      and (delete_at is not null) = (id = $1) and (binned_until is not null) = (id = $2)),
                   (select count(*) from draining)",
            )
            .bind(dated)
            .bind(binned)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(left, (3, 3, 0));

            // The link is over, and its address is not used again.
            let gone = read_share(&pool, link, |_| Ok(())).await.unwrap_err();
            assert_eq!(gone.kind, ErrorKind::NotFound);
            let mut writer = Writer::begin(&pool, used).await.unwrap();
            let again = writer.create_share(copy()).await.unwrap_err();
            assert_eq!(again.kind, ErrorKind::Conflict);
            drop(writer);

            // Whoever had read further learns it, and then hears of what comes next.
            assert_eq!(read(cursor).await.unwrap_err().kind, ErrorKind::Resync);
            let whole = read(0).await.unwrap();
            assert!(whole.chats.len() == 3 && whole.cursor > cursor);
            let mut writer = Writer::begin(&pool, used).await.unwrap();
            writer
                .create_chat(Uuid::now_v7(), b"wrapped", 1)
                .await
                .unwrap();
            writer.commit().await.unwrap();
            let news = read(whole.cursor).await.unwrap();
            assert_eq!(news.chats.len(), 1);
            cursor = news.cursor;
            sqlx::query("delete from chats where seq = $1")
                .bind(cursor)
                .execute(&pool)
                .await
                .unwrap();
            // No two restores are in the same moment.
            sleep(std::time::Duration::from_millis(10)).await;
        }
    }
}
