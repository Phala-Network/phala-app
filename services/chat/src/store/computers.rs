//! Which computer belongs to whom. A row without a vault is a blank one.

use uuid::Uuid;

use super::Writer;
use crate::error::{ErrorKind, Result};

/// A computer that a run has until it ends.
pub struct Taken {
    pub address: String,
    /// The vault had it before.
    pub known: bool,
}

impl Writer {
    /// Takes the vault's computer, or else a blank one, for this run. None if there
    /// is no blank one. `Busy` while another run has it.
    pub async fn take_computer(&mut self, run: Uuid) -> Result<Option<Taken>> {
        let own: Option<(String, bool)> = sqlx::query_as(
            "select address, exists (
               select from runs where vault_id = $1 and id = computers.run_id and id <> $2 and state = 'running')
             from computers where vault_id = $1",
        )
        .bind(self.vault)
        .bind(run)
        .fetch_optional(&mut *self.tx)
        .await?;
        if let Some((_, true)) = own {
            return Err(ErrorKind::Busy.into());
        }
        let known = own.is_some();
        let address: Option<String> = sqlx::query_scalar(
            "update computers set vault_id = $1, run_id = $2, used_at = now() where address = coalesce($3, (
               select address from computers where vault_id is null limit 1 for update skip locked))
             returning address",
        )
        .bind(self.vault)
        .bind(run)
        .bind(own.map(|(address, _)| address))
        .fetch_optional(&mut *self.tx)
        .await?;
        Ok(address.map(|address| Taken { address, known }))
    }

    /// Forgets the computer of this run, which is gone or no good. One that a later run
    /// has taken over stays. A bad one is noted for the program that makes them
    /// (`services/computer-pool`), so that it does not go on making such.
    pub async fn drop_computer(&mut self, address: &str, run: Uuid, bad: bool) -> Result<()> {
        let dropped = sqlx::query(
            "delete from computers where vault_id = $1 and address = $2 and run_id = $3",
        )
        .bind(self.vault)
        .bind(address)
        .bind(run)
        .execute(&mut *self.tx)
        .await?;
        if bad && dropped.rows_affected() == 1 {
            sqlx::query("update pool_machines set failed_at = now() where address = $1")
                .bind(address)
                .execute(&mut *self.tx)
                .await?;
        }
        Ok(())
    }
}
