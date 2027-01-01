//! The rows of runs. A running one belongs to its instance while its lease lasts.

use serde::{Deserialize, Serialize};
use sqlx::{FromRow, PgPool};
use time::OffsetDateTime;
use tokio::time::{Instant, sleep};
use uuid::Uuid;

use super::{LOCK_PAUSE, LOCK_TIME, Writer};
use crate::error::{ErrorKind, Result};
use crate::reply::EndState;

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

/// What a run writes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[serde(rename_all = "snake_case")]
#[sqlx(type_name = "text", rename_all = "snake_case")]
pub enum RunKind {
    #[default]
    Reply,
    /// A summary of earlier messages.
    Compaction,
}

impl RunState {
    /// How the run ended, if it has.
    pub fn end(self) -> Option<EndState> {
        match self {
            Self::Running => None,
            Self::Done => Some(EndState::Done),
            Self::Stopped => Some(EndState::Stopped),
            Self::Failed => Some(EndState::Failed),
            Self::Interrupted => Some(EndState::Interrupted),
        }
    }
}

impl From<EndState> for RunState {
    fn from(state: EndState) -> Self {
        match state {
            EndState::Done => Self::Done,
            EndState::Stopped => Self::Stopped,
            EndState::Failed => Self::Failed,
            EndState::Interrupted => Self::Interrupted,
        }
    }
}

#[derive(Clone, Debug, Serialize, FromRow)]
pub struct Run {
    pub id: Uuid,
    pub kind: RunKind,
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

/// A new run, or an id that must never start.
pub struct NewRun<'a> {
    pub id: Uuid,
    pub kind: RunKind,
    /// The chat and the reply record; none for a temporary chat.
    pub reply: Option<(Uuid, Uuid)>,
    pub instance: &'a str,
    pub state: RunState,
    pub lease_seconds: f64,
    /// Whether it has a small limit of its own, and is counted apart.
    pub limited: bool,
}

/// A run whose instance stopped renewing its lease is over, also before the next
/// change of its vault writes that down.
const RUN: &str = "select id, kind, instance, error, chat_id, record_id, created_at as started_at,
    case when state = 'running' and lease_until < clock_timestamp() then 'interrupted' else state end as state
  from runs";

pub async fn find_run(pool: &PgPool, vault: Uuid, id: Uuid) -> Result<Option<Run>> {
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{RUN} where vault_id = $1 and id = $2"
    )))
    .bind(vault)
    .bind(id)
    .fetch_optional(pool)
    .await?)
}

pub async fn active_runs(pool: &PgPool, vault: Uuid) -> Result<Vec<Run>> {
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{RUN} where vault_id = $1 and state = 'running' and lease_until >= clock_timestamp() order by created_at"
    )))
    .bind(vault)
    .fetch_all(pool)
    .await?)
}

/// The revision of a run's stored reply.
pub async fn reply_revision(pool: &PgPool, vault: Uuid, run: &Run) -> Result<Option<i64>> {
    Ok(sqlx::query_scalar(
        "select revision from records where vault_id = $1 and chat_id = $2 and id = $3",
    )
    .bind(vault)
    .bind(run.chat_id)
    .bind(run.record_id)
    .fetch_optional(pool)
    .await?)
}

/// Whether the chat of a run still takes something new: it is neither in the bin nor gone.
pub async fn takes_more(pool: &PgPool, vault: Uuid, chat: Uuid) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "select exists (select from chats where vault_id = $1 and id = $2
           and binned_until is null and deleted_at is null)",
    )
    .bind(vault)
    .bind(chat)
    .fetch_one(pool)
    .await?)
}

/// Ends the runs that this instance, or an earlier process at its address, leaves
/// behind.
pub async fn interrupt_instance(pool: &PgPool, instance: &str) -> Result<()> {
    let until = Instant::now() + LOCK_TIME;
    loop {
        sqlx::query(
            "update runs set state = 'interrupted', ended_at = now() where (vault_id, id) in (
               select vault_id, id from runs where instance = $1 and state = 'running' for update skip locked)",
        )
        .bind(instance)
        .execute(pool)
        .await?;
        let left: bool = sqlx::query_scalar(
            "select exists (select from runs where instance = $1 and state = 'running')",
        )
        .bind(instance)
        .fetch_one(pool)
        .await?;
        // One that is being saved is locked for a moment. If it stays so, its lease
        // runs out.
        if !left || Instant::now() >= until {
            return Ok(());
        }
        sleep(LOCK_PAUSE).await;
    }
}

/// Renews the leases of these runs and returns those that are lost: ended, or with
/// a lease that ran out. That is never renewed: someone may have written since. A
/// run that is being changed right now is left for the next time.
pub async fn renew_leases(
    pool: &PgPool,
    runs: &[(Uuid, Uuid)],
    lease_seconds: f64,
) -> Result<Vec<(Uuid, Uuid)>> {
    let (vaults, ids): (Vec<_>, Vec<_>) = runs.iter().copied().unzip();
    Ok(sqlx::query_as(
        "with held as (
           select * from unnest($1::uuid[], $2::uuid[]) as held (vault_id, id)
         ), free as (
           select vault_id, id from runs join held using (vault_id, id)
           where state = 'running' and lease_until >= clock_timestamp()
           for update of runs skip locked
         ), renewed as (
           update runs set lease_until = clock_timestamp() + make_interval(secs => $3)
           from free where runs.vault_id = free.vault_id and runs.id = free.id
         )
         select vault_id, id from held left join runs using (vault_id, id)
         where runs.state is distinct from 'running' or runs.lease_until < clock_timestamp()",
    )
    .bind(vaults)
    .bind(ids)
    .bind(lease_seconds)
    .fetch_all(pool)
    .await?)
}

/// Whether an operator wants this instance to drain. If so, tells them how many
/// runs it still has.
pub async fn drains(pool: &PgPool, instance: &str, unfinished: Option<i32>) -> Result<bool> {
    let marked = sqlx::query(
        "update draining set unfinished = $2, seen_at = clock_timestamp() where instance = $1",
    )
    .bind(instance)
    .bind(unfinished)
    .execute(pool)
    .await?;
    Ok(marked.rows_affected() > 0)
}

/// Which of these runs belong to a chat or a vault that was deleted, or wrote a
/// message that was erased.
pub async fn deleted_runs(pool: &PgPool, runs: &[(Uuid, Uuid)]) -> Result<Vec<(Uuid, Uuid)>> {
    let (vaults, ids): (Vec<_>, Vec<_>) = runs.iter().copied().unzip();
    Ok(sqlx::query_as(
        "select held.vault_id, held.id
         from unnest($1::uuid[], $2::uuid[]) as held (vault_id, id)
         left join runs on runs.vault_id = held.vault_id and runs.id = held.id
         left join chats on chats.vault_id = runs.vault_id and chats.id = runs.chat_id
           and chats.deleted_at is null
         where runs.id is null or (runs.chat_id is not null and (chats.id is null or runs.record_id is null))",
    )
    .bind(vaults)
    .bind(ids)
    .fetch_all(pool)
    .await?)
}

/// A run is known for twice as long as its id could start it. One whose lease ran
/// out counts as interrupted without having it written down.
pub(super) async fn purge_runs(pool: &PgPool) -> Result<()> {
    loop {
        let gone = sqlx::query(
            "delete from runs where (vault_id, id) in (
               select vault_id, id from runs
               where created_at < now() - interval '48 hours' and (state <> 'running' or lease_until < clock_timestamp())
               limit 1000 for update skip locked)",
        )
        .execute(pool)
        .await?;
        if gone.rows_affected() < 1000 {
            return Ok(());
        }
    }
}

impl Writer {
    pub async fn run(&mut self, id: Uuid) -> Result<Option<Run>> {
        Ok(sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "{RUN} where vault_id = $1 and id = $2"
        )))
        .bind(self.vault)
        .bind(id)
        .fetch_optional(&mut *self.tx)
        .await?)
    }

    /// How many runs were started in this vault in the last minute, those with a limit of
    /// their own or the others.
    pub async fn recent_starts(&mut self, limited: bool) -> Result<i64> {
        Ok(sqlx::query_scalar(
            "select count(*) from runs where vault_id = $1 and created_at > now() - interval '1 minute' and limited = $2",
        )
        .bind(self.vault)
        .bind(limited)
        .fetch_one(&mut *self.tx)
        .await?)
    }

    /// Whether a run of this kind is active in this chat.
    pub async fn is_busy(&mut self, chat: Uuid, kind: RunKind) -> Result<bool> {
        Ok(sqlx::query_scalar(
            "select exists (select from runs where vault_id = $1 and chat_id = $2 and kind = $3 and state = 'running')",
        )
        .bind(self.vault)
        .bind(chat)
        .bind(kind)
        .fetch_one(&mut *self.tx)
        .await?)
    }

    /// Whether a research is active in this vault.
    pub async fn is_researching(&mut self) -> Result<bool> {
        Ok(sqlx::query_scalar(
            "select exists (select from runs where vault_id = $1 and research and state = 'running'
               and lease_until >= clock_timestamp())",
        )
        .bind(self.vault)
        .fetch_one(&mut *self.tx)
        .await?)
    }

    pub async fn mark_research(&mut self, id: Uuid) -> Result<()> {
        sqlx::query("update runs set research = true where vault_id = $1 and id = $2")
            .bind(self.vault)
            .bind(id)
            .execute(&mut *self.tx)
            .await?;
        Ok(())
    }

    /// The lease counts from now, however long this transaction has waited.
    pub async fn insert_run(&mut self, run: NewRun<'_>) -> Result<Run> {
        let (chat, record) = run.reply.unzip();
        if let Some(chat) = chat {
            self.touch(chat).await?;
        }
        Ok(sqlx::query_as(
            "insert into runs (vault_id, id, chat_id, record_id, instance, state, lease_until, ended_at, kind, limited)
             values ($1, $2, $3, $4, $5, $6, clock_timestamp() + make_interval(secs => $7), case when $6 = 'running' then null else now() end, $8, $9)
             returning id, kind, instance, state, created_at as started_at, error, chat_id, record_id",
        )
        .bind(self.vault)
        .bind(run.id)
        .bind(chat)
        .bind(record)
        .bind(run.instance)
        .bind(run.state)
        .bind(run.lease_seconds)
        .bind(run.kind)
        .bind(run.limited)
        .fetch_one(&mut *self.tx)
        .await?)
    }

    /// Sets the state of a run whose lease still holds; the state it has if not.
    pub async fn set_run_state(
        &mut self,
        id: Uuid,
        state: RunState,
        error: Option<ErrorKind>,
    ) -> Result<Result<(), RunState>> {
        let updated: Option<Option<Uuid>> = sqlx::query_scalar(
            "update runs set state = $3, error = $4, ended_at = case when $3 = 'running' then null else now() end
             where vault_id = $1 and id = $2 and state = 'running' and lease_until >= clock_timestamp()
             returning chat_id",
        )
        .bind(self.vault)
        .bind(id)
        .bind(state)
        .bind(error.map(ErrorKind::name))
        .fetch_optional(&mut *self.tx)
        .await?;
        if let Some(chat) = updated {
            if state != RunState::Running {
                self.delete_run_files(id).await?;
                // The end of a reply, and not each save of it, is a change of the chat.
                if let Some(chat) = chat {
                    self.touch(chat).await?;
                }
            }
            return Ok(Ok(()));
        }
        let state: Option<RunState> =
            sqlx::query_scalar("select state from runs where vault_id = $1 and id = $2")
                .bind(self.vault)
                .bind(id)
                .fetch_optional(&mut *self.tx)
                .await?;
        Ok(Err(match state {
            // Its lease ran out, and nobody has written that down yet.
            Some(RunState::Running) => RunState::Interrupted,
            Some(state) => state,
            // Gone with its vault.
            None => RunState::Stopped,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::a_vault;
    use std::time::Duration;

    #[sqlx::test]
    async fn a_lease_that_runs_out_during_a_save_ends_it(pool: PgPool) {
        let vault = a_vault(&pool).await;
        let id = Uuid::now_v7();
        let mut writer = Writer::begin(&pool, vault).await.unwrap();
        let run = NewRun {
            id,
            kind: RunKind::Reply,
            reply: None,
            instance: "here",
            state: RunState::Running,
            lease_seconds: 60.0,
            limited: false,
        };
        writer.insert_run(run).await.unwrap();
        let set = writer.set_run_state(id, RunState::Running, None).await;
        assert_eq!(set.unwrap(), Ok(()));
        // Later than the transaction began.
        sqlx::query("update runs set lease_until = clock_timestamp()")
            .execute(&mut *writer.tx)
            .await
            .unwrap();
        for state in [RunState::Running, RunState::Done] {
            let set = writer.set_run_state(id, state, None).await;
            assert_eq!(set.unwrap(), Err(RunState::Interrupted), "{state:?}");
        }
    }

    #[sqlx::test]
    async fn a_run_that_is_being_saved_is_interrupted_too(pool: PgPool) {
        let vault = a_vault(&pool).await;
        let id = Uuid::now_v7();
        let mut writer = Writer::begin(&pool, vault).await.unwrap();
        let run = NewRun {
            id,
            kind: RunKind::Reply,
            reply: None,
            instance: "here",
            state: RunState::Running,
            lease_seconds: 60.0,
            limited: false,
        };
        writer.insert_run(run).await.unwrap();
        writer.commit().await.unwrap();
        let mut saving = Writer::begin(&pool, vault).await.unwrap();
        let set = saving.set_run_state(id, RunState::Running, None).await;
        assert_eq!(set.unwrap(), Ok(()));
        let (interrupted, ()) = tokio::join!(interrupt_instance(&pool, "here"), async {
            sleep(Duration::from_millis(200)).await;
            saving.commit().await.unwrap();
        });
        interrupted.unwrap();
        let run = find_run(&pool, vault, id).await.unwrap().unwrap();
        assert_eq!(run.state, RunState::Interrupted);
    }
}
