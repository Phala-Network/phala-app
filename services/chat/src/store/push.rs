//! Where push services reach the devices of a vault.

use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use super::Writer;
use crate::error::{ErrorKind, Result};
use crate::push::DEVICES;

#[derive(Debug, PartialEq, FromRow)]
pub struct PushAddress {
    pub id: Uuid,
    pub address: String,
}

pub async fn push_addresses(pool: &PgPool, vault: Uuid) -> Result<Vec<PushAddress>> {
    Ok(
        sqlx::query_as("select id, address from push_addresses where vault_id = $1 order by id")
            .bind(vault)
            .fetch_all(pool)
            .await?,
    )
}

/// Keeps the address of a device, for as long as it is said again in time. `verifier` is
/// that of the request: a device that lost its access meanwhile adds none.
pub async fn keep_push(
    pool: &PgPool,
    vault: Uuid,
    verifier: &[u8],
    device: &PushAddress,
) -> Result<()> {
    let known: bool = sqlx::query_scalar(
        "select exists (select from push_addresses where vault_id = $1 and id = $2 and address = $3
           and renewed_on = (now() at time zone 'utc')::date)",
    )
    .bind(vault)
    .bind(device.id)
    .bind(&device.address)
    .fetch_one(pool)
    .await?;
    if known {
        return Ok(());
    }
    let mut writer = Writer::begin(pool, vault).await?;
    if writer.access_verifier != verifier {
        return Err(ErrorKind::Locked.into());
    }
    // A browser may have a new id for an address that it had before.
    sqlx::query("delete from push_addresses where vault_id = $1 and address = $2 and id <> $3")
        .bind(vault)
        .bind(&device.address)
        .bind(device.id)
        .execute(&mut *writer.tx)
        .await?;
    sqlx::query(
        "insert into push_addresses (vault_id, id, kind, address) values ($1, $2, 'web', $3)
         on conflict (vault_id, id) do update set address = excluded.address, renewed_on = excluded.renewed_on",
    )
    .bind(vault)
    .bind(device.id)
    .bind(&device.address)
    .execute(&mut *writer.tx)
    .await?;
    sqlx::query(
        "delete from push_addresses where vault_id = $1 and id in (
           select id from push_addresses where vault_id = $1 and id <> $2
           order by renewed_on desc, id desc offset $3)",
    )
    .bind(vault)
    .bind(device.id)
    .bind(DEVICES - 1)
    .execute(&mut *writer.tx)
    .await?;
    writer.commit().await
}

/// Forgets a device; with an address, only if it is still that one.
pub async fn forget_push(
    pool: &PgPool,
    vault: Uuid,
    device: Uuid,
    address: Option<&str>,
) -> Result<()> {
    let mut writer = Writer::begin(pool, vault).await?;
    sqlx::query(
        "delete from push_addresses where vault_id = $1 and id = $2 and ($3 is null or address = $3)",
    )
    .bind(vault)
    .bind(device)
    .bind(address)
    .execute(&mut *writer.tx)
    .await?;
    writer.commit().await
}

/// Forgets those that nobody has said again for 90 days.
pub(super) async fn purge_push(pool: &PgPool) -> Result<()> {
    sqlx::query(
        "delete from push_addresses where (vault_id, id) in (
           select vault_id, id from push_addresses
           where renewed_on < (now() at time zone 'utc')::date - 90 for update skip locked)",
    )
    .execute(pool)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{a_vault, delete_vault, purge};

    #[sqlx::test]
    async fn a_vault_keeps_the_devices_it_heard_of_last(pool: PgPool) {
        let vault = a_vault(&pool).await;
        let verifier = Writer::begin(&pool, vault).await.unwrap().access_verifier;
        let device = |address: &str| PushAddress {
            id: Uuid::now_v7(),
            address: address.into(),
        };
        let keep = async |device: &PushAddress| keep_push(&pool, vault, &verifier, device).await;
        let kept = async || push_addresses(&pool, vault).await.unwrap();
        let first = device("first");
        keep(&first).await.unwrap();
        // The same browser with a new id, and a device with a new address.
        let again = device("first");
        keep(&again).await.unwrap();
        assert_eq!(kept().await, [again]);
        let moved = PushAddress {
            id: kept().await[0].id,
            address: "moved".into(),
        };
        keep(&moved).await.unwrap();
        // Gone is only what the push service spoke of.
        forget_push(&pool, vault, moved.id, Some("first"))
            .await
            .unwrap();
        assert_eq!(kept().await, [moved]);

        let age = async |address: &str, days: i32| {
            sqlx::query("update push_addresses set renewed_on = (now() at time zone 'utc')::date - $2 where address = $1")
                .bind(address)
                .bind(days)
                .execute(&pool)
                .await
                .unwrap();
        };
        age("moved", 90).await;
        purge(&pool).await.unwrap();
        for number in 1..DEVICES {
            keep(&device(&number.to_string())).await.unwrap();
        }
        assert_eq!(kept().await.len(), DEVICES as usize);
        keep(&device("one more")).await.unwrap();
        let left = kept().await;
        assert_eq!(left.len(), DEVICES as usize);
        assert!(left.iter().all(|device| device.address != "moved"));
        age("1", 91).await;
        purge(&pool).await.unwrap();
        assert_eq!(kept().await.len(), DEVICES as usize - 1);

        let stranger = keep_push(&pool, vault, &[9; 32], &device("late")).await;
        assert_eq!(stranger.unwrap_err().kind, ErrorKind::Locked);
        delete_vault(&pool, vault, Some([1; 32])).await.unwrap();
        assert_eq!(kept().await, []);
    }
}
