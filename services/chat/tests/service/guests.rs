//! The guest list of a trial.

use chat_service::GuestSettings;

use crate::*;

const CODE: &str = "a code that nobody can guess";

fn for_guests(places: i64) -> impl FnOnce(&mut Config) + Send + 'static {
    move |config| {
        let code_sha256 = Sha256::digest(CODE).into();
        config.guests = Some(GuestSettings {
            code_sha256,
            places,
        });
    }
}

async fn invite(device: &Device, code: &str) -> u16 {
    let body = json!({ "code": code });
    device.put("/v1/invitation", &body).await.status
}

#[sqlx::test(migrations = false)]
async fn only_invited_people_get_in_and_others_leave_nothing(pool: PgPool) {
    let upstream = upstream().await;
    let home = Instance::start_with(&upstream, &pool, for_guests(1)).await;
    let alice = Device::stranger(home.address, "redpill", "sk-alice").await;
    for path in ["/v1/vaults", "/v1/models", "/v1/vault", "/v1/changes"] {
        let refused = alice.get(path).await;
        assert_eq!(refused.status, 403, "{path}");
        assert_eq!(refused.kind().await, "notInvited", "{path}");
    }
    let chat = ChatOnDevice::new(&alice);
    let (run, _, start) = chat.first_run("quick", "Hello");
    assert_eq!(alice.put_run(run, &start).await.kind().await, "notInvited");
    let vault = alice.new_vault(&json!([]));
    let path = format!("/v1/vaults/{}", Uuid::new_v4());
    assert_eq!(alice.put(&path, &vault).await.kind().await, "notInvited");
    assert_eq!(invite(&alice, "another code").await, 403);
    let left = "select (select count(*) from people) + (select count(*) from vaults)
        + (select count(*) from guests) + (select count(*) from runs)";
    let left: i64 = sqlx::query_scalar(left).fetch_one(&pool).await.unwrap();
    assert_eq!((left, replies(&upstream)), (0, 0));

    // As it is pasted, with a space at its end. Once is enough, on every device and instance.
    assert_eq!(invite(&alice, &format!("{CODE} ")).await, 204);
    assert_eq!(invite(&alice, CODE).await, 204);
    let alice = Device::new(home.address, "redpill", "sk-alice").await;
    alice.make_vault().await;
    let elsewhere = Instance::start_with(&upstream, &pool, for_guests(0)).await;
    let phone = Device::new(elsewhere.address, "redpill", "sk-alice.phone").await;
    assert_eq!(phone.vaults().await.len(), 1);

    // The place is taken. The same name at the other provider is somebody else.
    for (issuer, credential) in [("redpill", "sk-bob"), ("phala", "sk-alice")] {
        let other = Device::stranger(home.address, issuer, credential).await;
        assert_eq!(invite(&other, CODE).await, 403);
        assert_eq!(other.get("/v1/vaults").await.status, 403);
    }
}

#[sqlx::test(migrations = false)]
async fn no_place_is_given_twice(pool: PgPool) {
    let upstream = upstream().await;
    let home = Instance::start_with(&upstream, &pool, for_guests(3)).await;
    let all = (0..10).map(|number| {
        let address = home.address;
        tokio::spawn(async move {
            let credential = format!("sk-guest{number}");
            let device = Device::stranger(address, "redpill", &credential).await;
            invite(&device, CODE).await
        })
    });
    let mut let_in = 0;
    for guest in all.collect::<Vec<_>>() {
        let_in += i32::from(guest.await.unwrap() == 204);
    }
    assert_eq!(let_in, 3);
}
