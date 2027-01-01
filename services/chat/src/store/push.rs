//! Where push services reach the devices of a vault.

use sha2::{Digest, Sha256};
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

/// How long an address counts after the device last said it.
const DAYS: i32 = 90;

/// Those that count. An instance from before they existed may have replaced the vault's key
/// or deleted it, and the upkeep comes only once an hour.
pub async fn push_addresses(pool: &PgPool, vault: Uuid) -> Result<Vec<PushAddress>> {
    Ok(sqlx::query_as(
        "select push_addresses.id, address from push_addresses join vaults on vaults.id = vault_id
         where vault_id = $1 and deleted_at is null and push_addresses.key_version = vaults.key_version
           and renewed_on > (now() at time zone 'utc')::date - $2
         order by push_addresses.id",
    )
    .bind(vault)
    .bind(DAYS)
    .fetch_all(pool)
    .await?)
}

/// Keeps the address of a device, for as long as it is said again in time. `verifier` is
/// that of the request: a device that lost its access meanwhile adds none. An address
/// belongs to one vault, and to one device of it.
pub async fn keep_push(
    pool: &PgPool,
    vault: Uuid,
    verifier: &[u8],
    device: &PushAddress,
) -> Result<()> {
    let mut writer = Writer::begin(pool, vault).await?;
    if writer.access_verifier != verifier {
        return Err(ErrorKind::Locked.into());
    }
    let hash = Sha256::digest(&device.address);
    sqlx::query(
        "delete from push_addresses where vault_id = $1 and id = $2 and address_hash <> $3",
    )
    .bind(vault)
    .bind(device.id)
    .bind(&hash[..])
    .execute(&mut *writer.tx)
    .await?;
    // Of two vaults that say it at once, the later one has it.
    sqlx::query(
        "insert into push_addresses (vault_id, id, kind, address, address_hash, key_version) values ($1, $2, 'web', $3, $4, $5)
         on conflict (address_hash) do update
           set vault_id = excluded.vault_id, id = excluded.id, key_version = excluded.key_version, renewed_on = excluded.renewed_on",
    )
    .bind(vault)
    .bind(device.id)
    .bind(&device.address)
    .bind(&hash[..])
    .bind(writer.key_version)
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
    // No other device has to hear of it.
    Ok(writer.tx.commit().await?)
}

pub async fn forget_push(pool: &PgPool, vault: Uuid, device: Uuid) -> Result<()> {
    let mut writer = Writer::begin(pool, vault).await?;
    sqlx::query("delete from push_addresses where vault_id = $1 and id = $2")
        .bind(vault)
        .bind(device)
        .execute(&mut *writer.tx)
        .await?;
    Ok(writer.tx.commit().await?)
}

/// Forgets what push services do not know any more, unless the device has a new address.
pub async fn forget_addresses(pool: &PgPool, vault: Uuid, addresses: &[&str]) -> Result<()> {
    let mut writer = Writer::begin(pool, vault).await?;
    sqlx::query("delete from push_addresses where vault_id = $1 and address = any($2)")
        .bind(vault)
        .bind(addresses)
        .execute(&mut *writer.tx)
        .await?;
    Ok(writer.tx.commit().await?)
}

/// Forgets those that do not count any more.
pub(super) async fn purge_push(pool: &PgPool) -> Result<()> {
    sqlx::query(
        "delete from push_addresses where (vault_id, id) in (
           select vault_id, push_addresses.id from push_addresses join vaults on vaults.id = vault_id
           where renewed_on <= (now() at time zone 'utc')::date - $1
             or deleted_at is not null or push_addresses.key_version <> vaults.key_version
           for update of push_addresses skip locked)",
    )
    .bind(DAYS)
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
        forget_addresses(&pool, vault, &["first"]).await.unwrap();
        assert_eq!(kept().await, [moved]);

        let age = async |address: &str, days: i32| {
            sqlx::query("update push_addresses set renewed_on = (now() at time zone 'utc')::date - $2 where address = $1")
                .bind(address)
                .bind(days)
                .execute(&pool)
                .await
                .unwrap();
        };
        age("moved", 89).await;
        purge(&pool).await.unwrap();
        for number in 1..DEVICES {
            keep(&device(&number.to_string())).await.unwrap();
        }
        assert_eq!(kept().await.len(), DEVICES as usize);
        keep(&device("one more")).await.unwrap();
        let left = kept().await;
        assert_eq!(left.len(), DEVICES as usize);
        assert!(left.iter().all(|device| device.address != "moved"));
        age("1", 90).await;
        purge(&pool).await.unwrap();
        assert_eq!(kept().await.len(), DEVICES as usize - 1);

        let stranger = keep_push(&pool, vault, &[9; 32], &device("late")).await;
        assert_eq!(stranger.unwrap_err().kind, ErrorKind::Locked);
        delete_vault(&pool, vault, Some([1; 32])).await.unwrap();
        assert_eq!(kept().await, []);
    }
    #[sqlx::test]
    async fn two_vaults_that_say_one_address_at_once_do_not_both_keep_it(pool: PgPool) {
        let vaults = [a_vault(&pool).await, a_vault(&pool).await];
        let verifier = async |vault| {
            let writer = Writer::begin(&pool, vault).await.unwrap();
            writer.access_verifier.clone()
        };
        let verifiers = [verifier(vaults[0]).await, verifier(vaults[1]).await];
        for round in 0..40 {
            let device = || PushAddress {
                id: Uuid::now_v7(),
                address: format!("address {round}"),
            };
            let (first, second) = (device(), device());
            let (one, other) = tokio::join!(
                keep_push(&pool, vaults[0], &verifiers[0], &first),
                keep_push(&pool, vaults[1], &verifiers[1], &second),
            );
            one.unwrap();
            other.unwrap();
            let kept: i64 =
                sqlx::query_scalar("select count(*) from push_addresses where address = $1")
                    .bind(&first.address)
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            assert_eq!(kept, 1, "{round}");
        }
    }
}
