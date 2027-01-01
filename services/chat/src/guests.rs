//! Who may use the service while it is a trial: whoever once gave the invitation code. Without
//! the setting, everybody may.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use serde::Deserialize;
use sha2::{Digest, Sha256};
use sqlx::PgPool;

use crate::error::{ErrorKind, Result};

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GuestSettings {
    /// SHA-256 of the code, in hex. Everybody can read the settings, so the code is a random
    /// one that nobody can guess from it.
    #[serde(with = "hex::serde")]
    pub code_sha256: [u8; 32],
    /// How many accounts may use the code. With 0 it lets in nobody new.
    pub places: i64,
}

pub struct Guests {
    settings: GuestSettings,
    /// Once let in, for good.
    known: Mutex<HashSet<(&'static str, Arc<str>)>>,
}

impl Guests {
    pub fn new(settings: GuestSettings) -> Self {
        Self {
            settings,
            known: Mutex::default(),
        }
    }

    /// Refuses whoever is not on the list.
    pub async fn check(
        &self,
        pool: &PgPool,
        issuer: &'static str,
        subject: &Arc<str>,
    ) -> Result<()> {
        let person = (issuer, subject.clone());
        if self.known.lock().unwrap().contains(&person) {
            return Ok(());
        }
        let listed: bool = sqlx::query_scalar(
            "select exists(select from guests where issuer = $1 and subject = $2)",
        )
        .bind(issuer)
        .bind(&**subject)
        .fetch_one(pool)
        .await?;
        if !listed {
            return Err(ErrorKind::NotInvited.into());
        }
        self.known.lock().unwrap().insert(person);
        Ok(())
    }

    /// Ties a place to this account, if the code is right and a place is left.
    pub async fn invite(
        &self,
        pool: &PgPool,
        issuer: &'static str,
        subject: &Arc<str>,
        code: &str,
    ) -> Result<()> {
        let digest: [u8; 32] = Sha256::digest(code.trim()).into();
        if digest != self.settings.code_sha256 {
            return Err(ErrorKind::NotInvited.into());
        }
        let mut tx = pool.begin().await?;
        // One after the other, on all instances, so that no place is given twice.
        sqlx::query("lock table guests in share row exclusive mode")
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "insert into guests select $1, $2 where (select count(*) from guests) < $3
             on conflict do nothing",
        )
        .bind(issuer)
        .bind(&**subject)
        .bind(self.settings.places)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        self.check(pool, issuer, subject).await
    }
}
