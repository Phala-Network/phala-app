//! The files that a message brings for the user's computer. They belong to one run, and
//! go with its end, or an hour after they came if it never started.

use sqlx::PgPool;
use uuid::Uuid;

use super::Writer;
use crate::error::{ErrorKind, Result};

/// Of all runs of a vault together. They do not count as stored.
const LIMIT: i64 = 64 * 1024 * 1024;
pub const RUN_FILES: usize = 10;
const KEPT: &str = "created_at > now() - interval '1 hour'";

impl Writer {
    /// Stores a file for a run that has not started. Sent again, it takes its own place.
    pub async fn write_run_file(&mut self, run: Uuid, id: Uuid, ciphertext: &[u8]) -> Result<()> {
        // One that was stopped before it started is known too.
        if self.run(run).await?.is_some() {
            return Err(ErrorKind::Conflict.into());
        }
        let (files, bytes): (i64, i64) = sqlx::query_as(
            "select count(*) filter (where run_id = $2), coalesce(sum(octet_length(ciphertext)), 0)::bigint
             from run_files where vault_id = $1 and not (run_id = $2 and id = $3)",
        )
        .bind(self.vault)
        .bind(run)
        .bind(id)
        .fetch_one(&mut *self.tx)
        .await?;
        if files >= RUN_FILES as i64 || bytes + ciphertext.len() as i64 > LIMIT {
            return Err(ErrorKind::TooLarge.into());
        }
        sqlx::query(
            "insert into run_files (vault_id, run_id, id, ciphertext) values ($1, $2, $3, $4)
             on conflict (vault_id, run_id, id) do update set ciphertext = $4",
        )
        .bind(self.vault)
        .bind(run)
        .bind(id)
        .bind(ciphertext)
        .execute(&mut *self.tx)
        .await?;
        Ok(())
    }

    pub async fn delete_run_files(&mut self, run: Uuid) -> Result<()> {
        sqlx::query("delete from run_files where vault_id = $1 and run_id = $2")
            .bind(self.vault)
            .bind(run)
            .execute(&mut *self.tx)
            .await?;
        Ok(())
    }
}

/// None if it never came, or is too old.
pub async fn read_run_file(
    pool: &PgPool,
    vault: Uuid,
    run: Uuid,
    id: Uuid,
) -> Result<Option<Vec<u8>>> {
    Ok(sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "select ciphertext from run_files where vault_id = $1 and run_id = $2 and id = $3 and {KEPT}"
    )))
    .bind(vault)
    .bind(run)
    .bind(id)
    .fetch_optional(pool)
    .await?)
}

/// Removes those that are an hour old, and those of runs that ended with their instance.
pub async fn purge_run_files(pool: &PgPool) -> Result<()> {
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "delete from run_files where (vault_id, run_id, id) in (
           select vault_id, run_id, id from run_files as file where not ({KEPT}) or exists (
             select from runs where vault_id = file.vault_id and id = file.run_id and state <> 'running')
           for update skip locked)"
    )))
    .execute(pool)
    .await?;
    Ok(())
}
