//! The program against a stand-in for Phala Cloud, which answers as the real one does,
//! and a real database with the chat service's tables.

mod platform;

use std::time::Duration;

use computer_pool::{Error, Platform, Pool, Settings, Timing};
use platform::{APP, Cloud, KEY, RELEASE, TEMPLATE};
use sqlx::PgPool;
use tokio::time::sleep;

fn settings() -> Settings {
    Settings {
        app: APP.into(),
        template: TEMPLATE.into(),
        release: RELEASE.into(),
        name: "computer".into(),
        ready: 1,
        max: 3,
        dollars_per_day: 5.0,
        dollars_per_hour: 0.12,
    }
}

fn timing() -> Timing {
    Timing {
        start_within: Duration::from_millis(400),
        noted_for: Duration::from_millis(400),
        silent_for: Duration::from_millis(300),
        off_after: Duration::from_secs(240),
        stuck_after: Duration::from_secs(3600),
        none_for: Duration::from_secs(600),
        pause: Duration::from_millis(100),
        longest_pause: Duration::from_millis(400),
    }
}

async fn start(cloud: &Cloud, pool: &PgPool, settings: Settings) -> Option<Pool> {
    let platform = Platform::new(&cloud.root, KEY, &settings.app).unwrap();
    let database = pool.acquire().await.unwrap().detach();
    let visitor = (cloud.visitor(), cloud.port);
    Pool::new(settings, timing(), platform, visitor, database)
        .await
        .unwrap()
}

/// Which computers the chat service has: address and whether it is taken.
async fn computers(pool: &PgPool) -> Vec<(String, bool)> {
    sqlx::query_as("select address, taken from pool_computers order by address")
        .fetch_all(pool)
        .await
        .unwrap()
}

async fn notes(pool: &PgPool) -> i64 {
    sqlx::query_scalar("select count(*) from pool_machines")
        .fetch_one(pool)
        .await
        .unwrap()
}

/// As the chat service takes one for a run.
async fn take(pool: &PgPool) -> String {
    sqlx::query_scalar(
        "with owner as (insert into vaults (id, issuer, subject, access_verifier, limit_bytes)
           values (gen_random_uuid(), 'issuer', gen_random_uuid(), '', 0) returning id),
         run as (insert into runs (vault_id, id, kind, instance, state, lease_until)
           select id, gen_random_uuid(), 'reply', 'instance', 'running', now() + interval '1 minute' from owner returning vault_id, id)
         update computers set vault_id = run.vault_id, run_id = run.id, used_at = now() from run
         where address = (select address from computers where vault_id is null limit 1)
         returning address",
    )
    .fetch_one(pool)
    .await
    .unwrap()
}

/// The run that has it ended so long ago.
async fn end_run(pool: &PgPool, address: &str, seconds: i32) {
    let ended = sqlx::query(
        "with computer as (update computers set used_at = now() - interval '1 day' where address = $1 returning run_id)
         update runs set state = 'done', ended_at = now() - make_interval(secs => $2)
         where id = (select run_id from computer)",
    );
    let ended = ended.bind(address).bind(seconds).execute(pool).await;
    assert_eq!(ended.unwrap().rows_affected(), 1);
}

async fn drop_computer(pool: &PgPool, address: &str) {
    sqlx::query("delete from computers where address = $1")
        .bind(address)
        .execute(pool)
        .await
        .unwrap();
}

/// Until nothing is left to do: one round deletes, in the next the platform still
/// lists the machine, and in the one after that it is gone.
async fn fill(pool: &mut Pool) {
    for _ in 0..3 {
        pool.round().await.unwrap();
    }
}

#[sqlx::test(migrations = "../chat/migrations")]
async fn a_used_one_is_replaced_and_deleted(pool: PgPool) {
    let cloud = Cloud::start().await;
    let mut keeper = start(&cloud, &pool, settings()).await.unwrap();
    // Nobody gets one that does not answer yet.
    cloud.set(|state| state.starts = false);
    fill(&mut keeper).await;
    assert_eq!(cloud.names(), ["computer-1"]);
    assert_eq!(computers(&pool).await, []);
    cloud.set(|state| state.up("computer-1"));
    fill(&mut keeper).await;
    let address = cloud.address("computer-1");
    assert_eq!(computers(&pool).await, [(address.clone(), false)]);

    cloud.set(|state| state.starts = true);
    assert_eq!(take(&pool).await, address);
    fill(&mut keeper).await;
    assert_eq!(cloud.names(), ["computer-1", "computer-2"]);
    assert_eq!(computers(&pool).await.len(), 2);
    // It is off, but its run does not know that yet.
    cloud.set(|state| state.off("computer-1"));
    fill(&mut keeper).await;
    assert_eq!(cloud.names(), ["computer-1", "computer-2"]);
    // Its disk goes too.
    end_run(&pool, &address, 0).await;
    fill(&mut keeper).await;
    assert_eq!(cloud.names(), ["computer-2"]);
    assert_eq!(
        computers(&pool).await,
        [(cloud.address("computer-2"), false)]
    );
    assert_eq!(notes(&pool).await, 1);
    // Never the one they are made like.
    assert!(cloud.has_template());

    // At most three, whatever is taken.
    for _ in 0..4 {
        if computers(&pool).await.iter().any(|(_, taken)| !taken) {
            take(&pool).await;
        }
        fill(&mut keeper).await;
    }
    assert_eq!(cloud.names().len(), 3);
    assert_eq!(cloud.made(), 4);
}

#[sqlx::test(migrations = "../chat/migrations")]
async fn no_good_ones_are_deleted(pool: PgPool) {
    let cloud = Cloud::start().await;
    let mut keeper = start(&cloud, &pool, settings()).await.unwrap();
    fill(&mut keeper).await;
    // The chat service did not accept it.
    drop_computer(&pool, &cloud.address("computer-1")).await;
    fill(&mut keeper).await;
    assert_eq!(cloud.names(), ["computer-2"]);
    fill(&mut keeper).await;

    // It answers no more, but it may be a moment only.
    cloud.set(|state| state.silence("computer-2"));
    keeper.round().await.unwrap();
    assert_eq!(cloud.names(), ["computer-2"]);
    sleep(timing().silent_for).await;
    fill(&mut keeper).await;
    assert_eq!(cloud.names(), ["computer-1"]);

    // One that never starts, and then the next.
    fill(&mut keeper).await;
    take(&pool).await;
    cloud.set(|state| state.starts = false);
    keeper.round().await.unwrap();
    assert_eq!(cloud.names(), ["computer-1", "computer-2"]);
    sleep(timing().start_within).await;
    keeper.round().await.unwrap();
    assert_eq!(cloud.deletions(), 3);
    // Not another one at once.
    keeper.round().await.unwrap();
    assert_eq!(cloud.names(), ["computer-1"]);
}

/// Gone is only what the platform does not find by its UUID.
#[sqlx::test(migrations = "../chat/migrations")]
async fn a_list_that_lacks_a_machine_deletes_nothing(pool: PgPool) {
    let cloud = Cloud::start().await;
    let mut keeper = start(&cloud, &pool, settings()).await.unwrap();
    fill(&mut keeper).await;
    let used = take(&pool).await;
    fill(&mut keeper).await;
    let (had, asked) = (computers(&pool).await, cloud.asked());
    assert_eq!(had.len(), 2);
    for (name, taken) in [("computer-1", true), ("computer-2", false)] {
        assert!(had.contains(&(cloud.address(name), taken)));
        cloud.set(|state| state.list_lacks = Some(name.into()));
        fill(&mut keeper).await;
        // Nor while it does not say, or says something else.
        for refusal in [(502, ""), (404, r#"{"detail":"Not Found"}"#)] {
            cloud.set(|state| state.find_refusal = Some(refusal));
            assert!(matches!(keeper.round().await, Err(Error::Platform(_))));
        }
        cloud.set(|state| state.find_refusal = None);
        assert_eq!(computers(&pool).await, had, "{name}");
        assert_eq!((cloud.deletions(), cloud.asked()), (0, asked), "{name}");
    }
    // One that is really gone is replaced.
    cloud.set(|state| {
        state.list_lacks = None;
        state.vanish("computer-2");
    });
    fill(&mut keeper).await;
    assert_eq!(cloud.names().len(), 2);
    assert!(computers(&pool).await.contains(&(used, true)));
}

/// The platform learns only within the hour that a machine switched itself off.
#[sqlx::test(migrations = "../chat/migrations")]
async fn a_used_one_goes_before_the_platform_knows_that_it_is_off(pool: PgPool) {
    let cloud = Cloud::start().await;
    let one = Settings {
        max: 1,
        ..settings()
    };
    let mut keeper = start(&cloud, &pool, one).await.unwrap();
    fill(&mut keeper).await;
    let used = take(&pool).await;
    let stays = async |keeper: &mut Pool, why: &str| {
        for _ in 0..5 {
            keeper.round().await.unwrap();
        }
        assert_eq!(cloud.deletions(), 0, "{why}");
        assert_eq!(computers(&pool).await, [(used.clone(), true)], "{why}");
    };
    cloud.set(|state| state.silence("computer-1"));
    stays(&mut keeper, "a run has it").await;
    end_run(&pool, &used, 200).await;
    stays(&mut keeper, "it may just be switching itself off").await;
    // Even if the platform says that it is off.
    end_run(&pool, &used, 250).await;
    cloud.set(|state| {
        state.off("computer-1");
        state.wake("computer-1");
    });
    stays(&mut keeper, "it answers").await;
    cloud.set(|state| state.up("computer-1"));

    // Not after one visit that fails, and then the place is free.
    cloud.set(|state| state.silence("computer-1"));
    for _ in 0..2 {
        keeper.round().await.unwrap();
        assert_eq!(cloud.deletions(), 0);
    }
    keeper.round().await.unwrap();
    assert_eq!(cloud.deletions(), 1);
    assert_eq!(computers(&pool).await, []);
    fill(&mut keeper).await;
    fill(&mut keeper).await;
    assert_eq!(cloud.made(), 2);
    assert_eq!(computers(&pool).await.len(), 1);

    // The chat service's instance died, so nobody ends its run.
    let used = take(&pool).await;
    sqlx::query("update computers set used_at = now() - interval '1 hour' where address = $1")
        .bind(&used)
        .execute(&pool)
        .await
        .unwrap();
    cloud.set(|state| state.off_at(&used));
    fill(&mut keeper).await;
    assert_eq!(cloud.deletions(), 1, "it may still be there");
    sqlx::query("update runs set lease_until = now() - interval '1 second'")
        .execute(&pool)
        .await
        .unwrap();
    keeper.round().await.unwrap();
    assert_eq!(cloud.deletions(), 2);
}

#[sqlx::test(migrations = "../chat/migrations")]
async fn a_used_one_that_stays_on_goes_after_an_hour(pool: PgPool) {
    let cloud = Cloud::start().await;
    let mut keeper = start(&cloud, &pool, settings()).await.unwrap();
    fill(&mut keeper).await;
    let used = take(&pool).await;
    let taken_at = "update computers set used_at = now() - interval '2 hours' where address = $1";
    let taken_at = sqlx::query(taken_at).bind(&used).execute(&pool).await;
    assert_eq!(taken_at.unwrap().rows_affected(), 1);
    fill(&mut keeper).await;
    assert_eq!(cloud.deletions(), 0, "a run has it");
    end_run(&pool, &used, 3500).await;
    fill(&mut keeper).await;
    assert_eq!(cloud.deletions(), 0, "it answers");
    end_run(&pool, &used, 3700).await;
    fill(&mut keeper).await;
    assert_eq!(cloud.deletions(), 1);
    assert_eq!(cloud.names(), ["computer-2"]);
}

#[sqlx::test(migrations = "../chat/migrations")]
async fn a_new_release_replaces_blank_ones(pool: PgPool) {
    let cloud = Cloud::start().await;
    let mut keeper = start(&cloud, &pool, settings()).await.unwrap();
    fill(&mut keeper).await;
    take(&pool).await;
    fill(&mut keeper).await;
    assert_eq!(cloud.names(), ["computer-1", "computer-2"]);
    drop(keeper);
    sleep(Duration::from_millis(100)).await;

    let release = "b".repeat(64);
    cloud.set(|state| state.releases.push(release.clone()));
    let settings = Settings {
        release,
        ..settings()
    };
    let mut keeper = start(&cloud, &pool, settings).await.unwrap();
    fill(&mut keeper).await;
    fill(&mut keeper).await;
    // The one in use may finish.
    assert_eq!(cloud.names(), ["computer-1", "computer-3"]);
}

#[sqlx::test(migrations = "../chat/migrations")]
async fn refusals_are_retried_ever_more_slowly(pool: PgPool) {
    let cloud = Cloud::start().await;
    let mut keeper = start(&cloud, &pool, settings()).await.unwrap();
    for (status, body) in platform::REFUSALS {
        cloud.set(|state| state.refusal = Some((status, body)));
        let asked = cloud.asked();
        keeper.round().await.unwrap();
        assert_eq!(cloud.asked(), asked + 1, "{status}");
        assert_eq!(notes(&pool).await, 0, "{status}");
        // Not at once.
        keeper.round().await.unwrap();
        assert_eq!(cloud.asked(), asked + 1, "{status}");
        sleep(timing().longest_pause).await;
    }
    assert_eq!(cloud.names(), [""; 0]);
    cloud.set(|state| state.refusal = None);
    fill(&mut keeper).await;
    assert_eq!(computers(&pool).await.len(), 1);

    // It lists nothing for a while: nothing is known, so nothing is done.
    cloud.set(|state| state.broken = true);
    assert!(matches!(keeper.round().await, Err(Error::Platform(_))));
    assert_eq!(computers(&pool).await.len(), 1);
    cloud.set(|state| state.broken = false);
    // A deletion that is refused is asked for again.
    cloud.set(|state| {
        state.off("computer-1");
        state.keeps = true;
    });
    fill(&mut keeper).await;
    assert_eq!(cloud.names(), ["computer-1", "computer-2"]);
    cloud.set(|state| state.keeps = false);
    fill(&mut keeper).await;
    assert_eq!(cloud.names(), ["computer-2"]);
    assert_eq!(notes(&pool).await, 1);
}

#[sqlx::test(migrations = "../chat/migrations")]
async fn an_answer_that_is_lost_leaves_nothing_behind(pool: PgPool) {
    let cloud = Cloud::start().await;
    let mut keeper = start(&cloud, &pool, settings()).await.unwrap();
    // It was made, though the answer says nothing of it. It is used.
    cloud.set(|state| state.loses_answers = true);
    fill(&mut keeper).await;
    assert_eq!(cloud.names(), ["computer-1"]);
    assert_eq!(computers(&pool).await.len(), 1);
    cloud.set(|state| state.loses_answers = false);

    // It was not made, and nothing says so. For a while it may still come.
    take(&pool).await;
    sleep(timing().pause).await;
    cloud.set(|state| {
        state.refusal = Some((500, r#"{"detail":"Failed to replicate CVM: no answer"}"#))
    });
    keeper.round().await.unwrap();
    assert_eq!(notes(&pool).await, 2);
    cloud.set(|state| state.refusal = None);
    sleep(timing().pause).await;
    let asked = cloud.asked();
    keeper.round().await.unwrap();
    assert_eq!(cloud.asked(), asked, "it could be a second one");
    sleep(timing().noted_for).await;
    fill(&mut keeper).await;
    assert_eq!(computers(&pool).await.len(), 2);
    // It comes after all, when nobody waits for it any more.
    cloud.set(|state| state.add("computer-7"));
    fill(&mut keeper).await;
    assert_eq!(cloud.names(), ["computer-1", "computer-2"]);
}

/// The program ends at every request and at every change of the database, one after
/// the other. The next always gets to the same end, with nothing left over.
#[sqlx::test(migrations = "../chat/migrations")]
async fn it_may_end_at_any_point(pool: PgPool) {
    let cloud = Cloud::start().await;
    // The steps go through several rounds, however slow this computer is.
    let mut first = start(&cloud, &pool, settings()).await.unwrap();
    fill(&mut first).await;
    let began = std::time::Instant::now();
    first.round().await.unwrap();
    let slice = (began.elapsed() / 6).max(Duration::from_micros(400));
    drop(first);
    for step in 0..60 {
        let mut keeper = loop {
            // The database frees the lock when it sees that the connection is gone.
            match start(&cloud, &pool, settings()).await {
                Some(keeper) => break keeper,
                None => sleep(Duration::from_millis(5)).await,
            }
        };
        let within = slice * step;
        let round = tokio::time::timeout(within, async {
            loop {
                keeper.round().await.unwrap();
            }
        });
        let _ = round.await;
        drop(keeper);
        // Meanwhile people take and finish.
        if step % 6 == 5 && computers(&pool).await.iter().any(|(_, taken)| !taken) {
            let address = take(&pool).await;
            end_run(&pool, &address, 0).await;
            cloud.set(|state| state.off_at(&address));
        }
        assert!(cloud.names().len() <= 3);
    }
    sleep(timing().noted_for).await;
    let mut keeper = start(&cloud, &pool, settings()).await.unwrap();
    for _ in 0..6 {
        keeper.round().await.unwrap();
    }
    let names = cloud.names();
    assert_eq!(names.len(), 1, "{names:?}");
    assert_eq!(computers(&pool).await, [(cloud.address(&names[0]), false)]);
    assert_eq!(notes(&pool).await, 1);
    assert!(cloud.made() > 5, "{}", cloud.made());
}

#[sqlx::test(migrations = "../chat/migrations")]
async fn it_stops_at_the_limit_of_a_day(pool: PgPool) {
    let cloud = Cloud::start().await;
    let mut keeper = start(&cloud, &pool, settings()).await.unwrap();
    fill(&mut keeper).await;
    let used = take(&pool).await;
    fill(&mut keeper).await;
    assert_eq!(cloud.names().len(), 2);
    let spent = || async {
        let spent = sqlx::query_scalar("select dollars from pool_days order by day desc limit 1");
        spent.fetch_one(&pool).await.unwrap()
    };
    // Two machines, since it was last there. No more than today counts for today.
    sqlx::query("update pool_days set dollars = 1, counted_at = now() - interval '1 second'")
        .execute(&pool)
        .await
        .unwrap();
    keeper.round().await.unwrap();
    let per_second = 2.0 * 0.12 / 3600.0;
    let counted: f64 = spent().await;
    // Within the first second of a day it is less.
    assert!(
        counted >= 1.0 && counted < 1.0 + 3.0 * per_second,
        "{counted}"
    );
    sqlx::query(
        "update pool_days set day = day - 3, dollars = 9, counted_at = now() - interval '3 days'",
    )
    .execute(&pool)
    .await
    .unwrap();
    keeper.round().await.unwrap();
    let counted: f64 = spent().await;
    assert!(counted <= 24.0 * 3600.0 * per_second, "{counted}");

    // The blank one goes. The one in use may finish, and none follows.
    sqlx::query("update pool_days set dollars = 5 where day = (select max(day) from pool_days)")
        .execute(&pool)
        .await
        .unwrap();
    fill(&mut keeper).await;
    assert_eq!(cloud.names(), ["computer-1"]);
    assert_eq!(computers(&pool).await, [(used.clone(), true)]);
    end_run(&pool, &used, 0).await;
    cloud.set(|state| state.off_at(&used));
    fill(&mut keeper).await;
    assert_eq!(cloud.names(), [""; 0]);
    assert_eq!((notes(&pool).await, computers(&pool).await.len()), (0, 0));
    assert!(cloud.has_template());
}

#[sqlx::test(migrations = "../chat/migrations")]
async fn it_is_off_unless_it_is_set(pool: PgPool) {
    let cloud = Cloud::start().await;
    let file = format!(
        r#"{{"app":"{APP}","template":"{TEMPLATE}","release":"{RELEASE}","name":"computer",
            "max":3,"dollars_per_day":5,"dollars_per_hour":0.12}}"#
    );
    let off: Settings = serde_json::from_str(&file).unwrap();
    let mut keeper = start(&cloud, &pool, off).await.unwrap();
    fill(&mut keeper).await;
    assert_eq!(cloud.asked(), 0);
}

/// A wrong setting must not delete what belongs to somebody else.
#[sqlx::test(migrations = "../chat/migrations")]
async fn foreign_machines_are_left_alone(pool: PgPool) {
    let cloud = Cloud::start().await;
    cloud.set(|state| {
        state.add("chat-production-1");
        state.add("computer");
        state.add("computer-one");
        state.add("computers-1");
    });
    let foreign = cloud.names();

    // Another app: the platform lists nothing, or another one's machines.
    let other = Settings {
        app: "f".repeat(40),
        ..settings()
    };
    let mut keeper = start(&cloud, &pool, other).await.unwrap();
    assert!(matches!(keeper.round().await, Err(Error::Settings(_))));
    cloud.set(|state| state.lists_any_app = true);
    assert!(matches!(keeper.round().await, Err(Error::Settings(_))));
    cloud.set(|state| state.lists_any_app = false);
    drop(keeper);
    sleep(Duration::from_millis(100)).await;

    // The right app without the template of the settings.
    cloud.set(|state| state.add("computer-5"));
    let other = Settings {
        template: "00000000-0000-4000-8000-000000000000".into(),
        ..settings()
    };
    let mut keeper = start(&cloud, &pool, other).await.unwrap();
    assert!(matches!(keeper.round().await, Err(Error::Settings(_))));
    assert_eq!((cloud.deletions(), cloud.asked()), (0, 0));
    drop(keeper);
    sleep(Duration::from_millis(100)).await;

    // All is right, but the database is another program's, or lost: it notes none of them.
    let mut keeper = start(&cloud, &pool, settings()).await.unwrap();
    for _ in 0..2 {
        assert!(matches!(keeper.round().await, Err(Error::Settings(_))));
    }
    assert_eq!((cloud.deletions(), cloud.asked()), (0, 0));

    // Somebody deleted that one by hand. Now only what has a name of ours goes.
    cloud.set(|state| state.vanish("computer-5"));
    fill(&mut keeper).await;
    cloud.set(|state| state.add("computer-6"));
    fill(&mut keeper).await;
    assert!(cloud.has_template());
    let mut left = foreign;
    left.push("computer-1".into());
    left.sort();
    assert_eq!(cloud.names(), left);
    assert_eq!(cloud.deletions(), 1);
    drop(keeper);
    sleep(Duration::from_millis(100)).await;

    // The template of the settings is a computer, so the real one would be one too many.
    cloud.set(|state| state.rename_template("computer-9"));
    let other = Settings {
        template: cloud.uuid("computer-1"),
        ..settings()
    };
    for wrong in [other, settings()] {
        let mut keeper = start(&cloud, &pool, wrong).await.unwrap();
        assert!(matches!(keeper.round().await, Err(Error::Settings(_))));
        drop(keeper);
        sleep(Duration::from_millis(100)).await;
    }
    assert!(cloud.has_template());
    assert_eq!(cloud.deletions(), 1);
}

#[sqlx::test(migrations = "../chat/migrations")]
async fn one_program_works_at_a_time(pool: PgPool) {
    let cloud = Cloud::start().await;
    let first = start(&cloud, &pool, settings()).await.unwrap();
    assert!(start(&cloud, &pool, settings()).await.is_none());
    drop(first);
    sleep(Duration::from_millis(100)).await;
    assert!(start(&cloud, &pool, settings()).await.is_some());
}

/// With the rights of the README it works, and sees nothing of whose a computer is.
#[sqlx::test(migrations = "../chat/migrations")]
async fn its_database_user_sees_no_people(pool: PgPool) {
    let guide = include_str!("../README.md");
    let (_, rest) = guide.split_once("```sql\n").unwrap();
    let (grants, _) = rest.split_once("```").unwrap();
    // A user is one of the whole server, which other tests share.
    let name = format!("pool_{}", std::process::id());
    let grants = grants
        .replace("computer_pool", &name)
        .replace("'…'", "'secret'");
    sqlx::raw_sql(sqlx::AssertSqlSafe(grants))
        .execute(&pool)
        .await
        .unwrap();

    let cloud = Cloud::start().await;
    let options = (*pool.connect_options()).clone();
    let options = options.username(&name).password("secret");
    let limited = PgPool::connect_with(options).await.unwrap();
    let mut keeper = start(&cloud, &limited, settings()).await.unwrap();
    fill(&mut keeper).await;
    end_run(&pool, &take(&pool).await, 0).await;
    cloud.set(|state| state.off("computer-1"));
    fill(&mut keeper).await;
    fill(&mut keeper).await;
    assert_eq!(cloud.names(), ["computer-2"]);
    for table in ["computers", "vaults", "chats", "records", "blobs", "runs"] {
        let read = sqlx::AssertSqlSafe(format!("select from {table}"));
        let refused = sqlx::query(read).execute(&limited).await.unwrap_err();
        let code = refused
            .into_database_error()
            .unwrap()
            .code()
            .unwrap()
            .into_owned();
        assert_eq!(code, "42501", "{table}");
    }
    let take = "update pool_computers set address = address";
    assert!(sqlx::query(take).execute(&limited).await.is_err());

    drop(keeper);
    limited.close().await;
    let remove = sqlx::AssertSqlSafe(format!("drop owned by {name}; drop role {name}"));
    sqlx::raw_sql(remove).execute(&pool).await.unwrap();
}
