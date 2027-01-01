//! The program against a stand-in for Phala Cloud, which answers as the real one does,
//! and a real database with the chat service's tables.

mod platform;

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use computer_pool::{Address, Error, Platform, Pool, Settings, Timing};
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

/// The real times, but for what it keeps in memory. `later` lets the others pass.
fn timing() -> Timing {
    Timing {
        silent_for: Duration::from_millis(300),
        ..Timing::default()
    }
}

/// So much time passes for the notes of machines.
async fn later(pool: &PgPool, time: Duration) {
    let pass = "update pool_machines set asked_at = asked_at - make_interval(secs => $1),
                  failed_at = failed_at - make_interval(secs => $1),
                  retired_at = retired_at - make_interval(secs => $1),
                  tried_at = tried_at - make_interval(secs => $1)";
    let pass = sqlx::query(pass).bind(time.as_secs_f64()).execute(pool);
    pass.await.unwrap();
}

async fn start(cloud: &Cloud, pool: &PgPool, settings: Settings) -> Option<Pool> {
    let platform = Platform::new(&cloud.root, KEY, &settings.app).unwrap();
    let database = pool.acquire().await.unwrap().detach();
    let port = cloud.port;
    let address: Address = Box::new(move |machine| machine.address(port));
    let visitor = (cloud.visitor(), address);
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

/// How many machines it still has or waits for.
async fn notes(pool: &PgPool) -> i64 {
    sqlx::query_scalar("select count(*) from pool_machines where state <> 'gone'")
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Another program after this one. The database frees the lock when it sees that the
/// connection is gone.
async fn restart(cloud: &Cloud, pool: &PgPool, settings: Settings) -> Pool {
    loop {
        match start(cloud, pool, settings.clone()).await {
            Some(keeper) => return keeper,
            None => sleep(Duration::from_millis(5)).await,
        }
    }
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

/// A database user with the rights of the program. It is one of the whole server, which other
/// tests share, so it gets a name of its own.
async fn allow(pool: &PgPool, what: &str) -> String {
    let name = format!("pool_{what}_{}", std::process::id());
    let rights = include_str!("../../chat/database/pool-rights.sql");
    let rights = rights.replace("to computer_pool;", &format!("to {name};"));
    let rights = format!("create role {name} login password 'secret'; {rights}");
    let rights = sqlx::raw_sql(sqlx::AssertSqlSafe(rights));
    rights.execute(pool).await.unwrap();
    name
}

async fn forbid(pool: &PgPool, name: &str) {
    let remove = sqlx::AssertSqlSafe(format!("drop owned by {name}; drop role {name}"));
    sqlx::raw_sql(remove).execute(pool).await.unwrap();
}

/// What the main machine of the database says of the computers, for the program's user `name`.
async fn alarms(pool: &PgPool, name: &str) -> Vec<String> {
    let alarms = include_str!("../../chat/database/pool-alarms.sql");
    assert!(alarms.contains("'computer_pool'"));
    let alarms = alarms.replace("'computer_pool'", &format!("'{name}'"));
    let alarms = sqlx::query_scalar(sqlx::AssertSqlSafe(alarms));
    alarms.fetch_all(pool).await.unwrap()
}

async fn drop_computer(pool: &PgPool, address: &str) {
    sqlx::query("delete from computers where address = $1")
        .bind(address)
        .execute(pool)
        .await
        .unwrap();
}

#[derive(Clone)]
struct Log(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Log {
    fn write(&mut self, text: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().write(text)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for Log {
    type Writer = Self;

    fn make_writer(&'a self) -> Self {
        self.clone()
    }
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
    assert_eq!(cloud.names(), [""; 0]);

    // One that never starts, and then the next.
    later(&pool, timing().pause).await;
    fill(&mut keeper).await;
    take(&pool).await;
    cloud.set(|state| state.starts = false);
    keeper.round().await.unwrap();
    assert_eq!(cloud.names(), ["computer-3", "computer-4"]);
    later(&pool, timing().start_within).await;
    keeper.round().await.unwrap();
    assert_eq!(cloud.deletions(), 3);
    // Not another one at once.
    keeper.round().await.unwrap();
    assert_eq!(cloud.names(), ["computer-3"]);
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
        for refusal in [
            (502, ""),
            (404, r#"{"detail":"Not Found"}"#),
            (404, r#"{"detail":"no page /cvms, see ERR-03-001"}"#),
        ] {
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

    let release = "b".repeat(64);
    cloud.set(|state| state.releases.push(release.clone()));
    let settings = Settings {
        release,
        ..settings()
    };
    let mut keeper = restart(&cloud, &pool, settings).await;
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
        later(&pool, timing().longest_pause).await;
    }
    assert_eq!(cloud.names(), [""; 0]);
    cloud.set(|state| state.refusal = None);
    fill(&mut keeper).await;
    // A name is used once, so one that somebody else has is no hindrance.
    assert_eq!(cloud.names(), ["computer-7"]);
    assert_eq!(computers(&pool).await.len(), 1);

    // It lists nothing for a while: nothing is known, so nothing is done.
    cloud.set(|state| state.broken = true);
    assert!(matches!(keeper.round().await, Err(Error::Platform(_))));
    assert_eq!(computers(&pool).await.len(), 1);
    cloud.set(|state| state.broken = false);
    // A deletion that is refused is asked for again.
    cloud.set(|state| {
        state.off("computer-7");
        state.keeps = true;
    });
    fill(&mut keeper).await;
    later(&pool, timing().longest_pause).await;
    fill(&mut keeper).await;
    assert_eq!(cloud.names(), ["computer-7", "computer-8"]);
    cloud.set(|state| state.keeps = false);
    later(&pool, timing().longest_pause).await;
    fill(&mut keeper).await;
    assert_eq!(cloud.names(), ["computer-8"]);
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
    later(&pool, timing().pause).await;
    cloud.set(|state| {
        state.refusal = Some((500, r#"{"detail":"Failed to replicate CVM: no answer"}"#))
    });
    keeper.round().await.unwrap();
    assert_eq!(notes(&pool).await, 2);
    cloud.set(|state| state.refusal = None);
    later(&pool, timing().pause).await;
    let asked = cloud.asked();
    keeper.round().await.unwrap();
    assert_eq!(cloud.asked(), asked, "it could be a second one");
    later(&pool, timing().comes_within).await;
    fill(&mut keeper).await;
    assert_eq!(cloud.names(), ["computer-1", "computer-3"]);
    // It comes after all, when nobody waits for it any more.
    cloud.set(|state| state.add("computer-2"));
    fill(&mut keeper).await;
    assert_eq!(cloud.names(), ["computer-1", "computer-3"]);
    assert_eq!(computers(&pool).await.len(), 2);
}

/// Review 3: it was the only one, and nobody had a note of it when it came.
#[sqlx::test(migrations = "../chat/migrations")]
async fn one_that_comes_late_is_known(pool: PgPool) {
    let cloud = Cloud::start().await;
    let one = Settings {
        max: 1,
        ..settings()
    };
    let mut keeper = start(&cloud, &pool, one.clone()).await.unwrap();
    cloud.set(|state| state.refusal = Some((504, "")));
    keeper.round().await.unwrap();
    assert_eq!(cloud.asked(), 1);
    cloud.set(|state| state.refusal = None);
    // It may still come, so it counts for the limit, also in the next program.
    drop(keeper);
    later(&pool, timing().comes_within).await;
    let mut keeper = restart(&cloud, &pool, one.clone()).await;
    fill(&mut keeper).await;
    assert_eq!(cloud.asked(), 1);
    // Not for good.
    later(&pool, timing().counts_for).await;
    fill(&mut keeper).await;
    assert_eq!(cloud.names(), ["computer-2"]);
    drop(keeper);

    // Nothing is wanted any more when it comes.
    let off = Settings { ready: 0, ..one };
    let mut keeper = restart(&cloud, &pool, off).await;
    fill(&mut keeper).await;
    assert_eq!(cloud.names(), [""; 0]);
    cloud.set(|state| state.add("computer-1"));
    fill(&mut keeper).await;
    assert_eq!(cloud.names(), [""; 0]);
    assert_eq!((notes(&pool).await, cloud.made()), (0, 2));
}

/// Review 1: B was about to be deleted, and somebody got it.
#[sqlx::test(migrations = "../chat/migrations")]
async fn one_that_is_to_go_is_never_given(pool: PgPool) {
    let cloud = Cloud::start().await;
    let two = Settings {
        ready: 2,
        ..settings()
    };
    let mut keeper = start(&cloud, &pool, two.clone()).await.unwrap();
    keeper.round().await.unwrap();
    assert_eq!(cloud.names(), ["computer-1", "computer-2"]);
    cloud.set(|state| state.silence("computer-2"));
    keeper.round().await.unwrap();
    let first = cloud.address("computer-1");
    assert_eq!(computers(&pool).await, [(first.clone(), false)]);
    drop(keeper);

    // Only one is wanted. The deletion of the other takes long, and it answers now.
    cloud.set(|state| state.is_slow = true);
    let mut keeper = restart(&cloud, &pool, settings()).await;
    keeper.round().await.unwrap();
    assert_eq!(cloud.deletions(), 1);
    cloud.set(|state| state.up("computer-2"));
    assert_eq!(take(&pool).await, first);
    drop(keeper);
    // Two are wanted again, and the list is even older than the deletion.
    let mut keeper = restart(&cloud, &pool, two).await;
    let second = cloud.address("computer-2");
    for _ in 0..3 {
        cloud.set(|state| state.forget_deletions());
        keeper.round().await.unwrap();
        let known = computers(&pool).await;
        assert!(known.iter().all(|(address, _)| *address != second));
    }
    cloud.set(|state| state.is_slow = false);
    later(&pool, timing().delete_again).await;
    for _ in 0..3 {
        fill(&mut keeper).await;
    }
    assert_eq!(cloud.names(), ["computer-1", "computer-3", "computer-4"]);
}

/// Review 2: a new name made a computer in use look like one that nobody knows.
#[sqlx::test(migrations = "../chat/migrations")]
async fn a_machine_is_known_by_its_uuid(pool: PgPool) {
    let cloud = Cloud::start().await;
    let mut keeper = start(&cloud, &pool, settings()).await.unwrap();
    fill(&mut keeper).await;
    let used = take(&pool).await;
    fill(&mut keeper).await;
    let had = computers(&pool).await;
    for (name, other) in [("computer-1", "computer-7"), ("computer-7", "mine")] {
        cloud.set(|state| state.rename(name, other));
        fill(&mut keeper).await;
        assert_eq!(computers(&pool).await, had, "{other}");
        assert_eq!((cloud.deletions(), cloud.made()), (0, 2), "{other}");
    }
    // Nor does it stay when it is used up.
    end_run(&pool, &used, 0).await;
    cloud.set(|state| state.off_at(&used));
    fill(&mut keeper).await;
    assert_eq!(cloud.names(), ["computer-2"]);

    // Another machine has the name of one. Nothing happens until somebody has looked,
    // though there is something to do.
    let used = take(&pool).await;
    end_run(&pool, &used, 0).await;
    cloud.set(|state| {
        state.off_at(&used);
        state.add("computer-2");
    });
    let asked = cloud.asked();
    for _ in 0..2 {
        let round = keeper.round().await;
        assert!(matches!(round, Err(Error::Unclear { .. })), "{round:?}");
    }
    assert_eq!((cloud.deletions(), cloud.asked()), (1, asked));
    assert_eq!(computers(&pool).await, [(used, true)]);
}

/// Review 4: what is made ends at once, and the next was made in the same round.
#[sqlx::test(migrations = "../chat/migrations")]
async fn machines_that_fail_at_once_are_made_ever_more_slowly(pool: PgPool) {
    let logged = Arc::new(Mutex::new(Vec::new()));
    let log = tracing_subscriber::fmt().with_writer(Log(logged.clone()));
    let _log = tracing::subscriber::set_default(log.finish());
    let cloud = Cloud::start().await;
    cloud.set(|state| state.breaks = true);
    // A new start changes nothing about it.
    let mut made = 0;
    for seconds in [0, 10, 20, 40, 80, 160] {
        let mut keeper = restart(&cloud, &pool, settings()).await;
        if seconds > 0 {
            later(&pool, Duration::from_secs(seconds - 5)).await;
            fill(&mut keeper).await;
            assert_eq!(cloud.made(), made, "{seconds}");
            later(&pool, Duration::from_secs(5)).await;
        }
        fill(&mut keeper).await;
        made += 1;
        assert_eq!(cloud.made(), made, "{seconds}");
    }
    let alarms = String::from_utf8(logged.lock().unwrap().clone()).unwrap();
    let alarms = alarms.matches("one computer after the other fails").count();
    assert!(alarms >= 1);
    // One that works does not make all forget it.
    cloud.set(|state| state.breaks = false);
    later(&pool, timing().longest_pause).await;
    let mut keeper = restart(&cloud, &pool, settings()).await;
    fill(&mut keeper).await;
    assert_eq!(computers(&pool).await.len(), 1);
    cloud.set(|state| {
        state.off("computer-7");
        state.breaks = true;
    });
    let made = cloud.made();
    fill(&mut keeper).await;
    assert_eq!(cloud.made(), made);
}

/// However many are to go, what comes after them in a round has its turn, and so has
/// each of them.
#[sqlx::test(migrations = "../chat/migrations")]
async fn a_round_deletes_only_some(pool: PgPool) {
    let cloud = Cloud::start().await;
    let many = Settings {
        ready: 6,
        max: 20,
        ..settings()
    };
    let mut keeper = start(&cloud, &pool, many.clone()).await.unwrap();
    fill(&mut keeper).await;
    assert_eq!(computers(&pool).await.len(), 6);
    drop(keeper);
    let release = "b".repeat(64);
    cloud.set(|state| {
        state.releases.push(release.clone());
        state.keeps = true;
    });
    let mut keeper = restart(&cloud, &pool, Settings { release, ..many }).await;
    keeper.round().await.unwrap();
    cloud.set(|state| assert_eq!(state.deleted.len(), 4));
    assert_eq!(cloud.made(), 9);
    keeper.round().await.unwrap();
    assert_eq!(cloud.deletions(), 6);
}

/// Review 2, 1: the platform had begun to delete it and stopped, so it was listed as
/// `deleting` and never asked for again.
#[sqlx::test(migrations = "../chat/migrations")]
async fn a_deletion_that_hangs_is_asked_for_again(pool: PgPool) {
    let logged = Arc::new(Mutex::new(Vec::new()));
    let log = tracing_subscriber::fmt().with_writer(Log(logged.clone()));
    let _log = tracing::subscriber::set_default(log.finish());
    let alarms = || {
        let logged = String::from_utf8(logged.lock().unwrap().clone()).unwrap();
        let alarms = logged
            .lines()
            .filter(|line| line.contains("does not delete these machines"));
        alarms.filter(|line| line.contains("computer-1")).count()
    };
    let cloud = Cloud::start().await;
    let one = Settings {
        max: 1,
        ..settings()
    };
    let mut keeper = start(&cloud, &pool, one.clone()).await.unwrap();
    fill(&mut keeper).await;
    cloud.set(|state| {
        state.off("computer-1");
        state.gives_up = true;
    });
    fill(&mut keeper).await;
    // Half an hour. The pauses grow, whatever starts anew.
    let (mut asked, mut pauses) = (1, vec![0]);
    for step in 0..58 {
        if step % 10 == 0 {
            drop(keeper);
            keeper = restart(&cloud, &pool, one.clone()).await;
        }
        later(&pool, Duration::from_secs(30)).await;
        keeper.round().await.unwrap();
        *pauses.last_mut().unwrap() += 30;
        cloud.set(|state| {
            if state.deleted.len() > asked {
                asked += 1;
                pauses.push(0);
            }
            assert_eq!(state.deleted.len(), asked);
        });
    }
    pauses.pop();
    assert!(pauses.is_sorted() && pauses[0] >= 60, "{pauses:?}");
    assert!((4..=6).contains(&pauses.len()), "{pauses:?}");
    assert_eq!((cloud.made(), alarms()), (1, 0));
    later(&pool, timing().gone_within).await;
    cloud.set(|state| state.gives_up = false);
    fill(&mut keeper).await;
    assert_eq!(alarms(), 1);
    fill(&mut keeper).await;
    assert_eq!(cloud.names(), ["computer-2"]);
    assert_eq!((notes(&pool).await, cloud.deletions()), (1, 1));
}

/// Review 2, 2: its host failed, so it never got a UUID. Nobody counted or deleted it, and
/// the app was called drained.
#[sqlx::test(migrations = "../chat/migrations")]
async fn one_that_never_got_a_uuid_is_deleted(pool: PgPool) {
    let logged = Arc::new(Mutex::new(Vec::new()));
    let log = tracing_subscriber::fmt().with_writer(Log(logged.clone()));
    let _log = tracing::subscriber::set_default(log.finish());
    let told = |what: &str| {
        let logged = String::from_utf8(logged.lock().unwrap().clone()).unwrap();
        logged.lines().filter(|line| line.contains(what)).count()
    };
    let cloud = Cloud::start().await;
    cloud.set(|state| {
        state.host_fails = true;
        state.keeps = true;
    });
    let one = Settings {
        max: 1,
        ..settings()
    };
    let mut keeper = start(&cloud, &pool, one.clone()).await.unwrap();
    fill(&mut keeper).await;
    assert_eq!(cloud.names(), ["computer-1"]);
    drop(keeper);
    // It counts for the limit as long as it is there.
    later(&pool, timing().counts_for).await;
    let mut keeper = restart(&cloud, &pool, one.clone()).await;
    fill(&mut keeper).await;
    assert_eq!(cloud.asked(), 1);
    drop(keeper);
    // Nor is it drained. Somebody has to look at it.
    let mut keeper = restart(&cloud, &pool, Settings { ready: 0, ..one }).await;
    fill(&mut keeper).await;
    assert_eq!(told("drained"), 0);
    let alarms = told("does not delete these machines names=[\"computer-1\"]");
    assert!(alarms > 0);

    cloud.set(|state| state.keeps = false);
    later(&pool, timing().longest_pause).await;
    fill(&mut keeper).await;
    assert_eq!(cloud.names(), [""; 0]);
    assert_eq!((notes(&pool).await, told("drained")), (0, 1));
}

/// One that is listed before its host has made it is waited for, and is not lost.
#[sqlx::test(migrations = "../chat/migrations")]
async fn one_may_get_its_uuid_later(pool: PgPool) {
    let cloud = Cloud::start().await;
    cloud.set(|state| state.refusal = Some((504, "")));
    let mut keeper = start(&cloud, &pool, settings()).await.unwrap();
    keeper.round().await.unwrap();
    cloud.set(|state| {
        state.refusal = None;
        state.add_without_uuid("computer-1", "creating");
    });
    fill(&mut keeper).await;
    later(&pool, timing().comes_within).await;
    fill(&mut keeper).await;
    assert_eq!(cloud.names(), ["computer-1"]);
    assert_eq!(computers(&pool).await, []);
    cloud.set(|state| state.host_answers("computer-1"));
    fill(&mut keeper).await;
    assert_eq!(
        computers(&pool).await,
        [(cloud.address("computer-1"), false)]
    );
    assert_eq!((cloud.asked(), cloud.deletions()), (1, 0));
}

/// What the platform says in words could repeat the key.
#[tokio::test]
async fn a_refusal_is_told_by_its_code() {
    let cloud = Cloud::start().await;
    let platform = Platform::new(&cloud.root, KEY, APP).unwrap();
    for (status, body, told) in [
        (
            403,
            r#"{"detail":{"error_code":"ERR-06-016","message":"phak_test may not"}}"#,
            "the platform refused: 403 Forbidden ERR-06-016",
        ),
        (
            403,
            r#"{"detail":{"error_code":"ERR-phak_test"}}"#,
            "the platform refused: 403 Forbidden without a code",
        ),
        (
            platform::REFUSALS[4].0,
            platform::REFUSALS[4].1,
            "the platform refused: 409 Conflict ERR-01-004",
        ),
        (
            502,
            "x-api-key: phak_test",
            "the platform failed: 502 Bad Gateway",
        ),
    ] {
        cloud.set(|state| state.refusal = Some((status, body)));
        let refused = platform.make("computer-1", RELEASE).await.unwrap_err();
        assert_eq!(refused.to_string(), told);
    }
}

/// The program ends at every request and at every change of the database, one after
/// the other. The next always gets to the same end, with nothing left over.
#[sqlx::test(migrations = "../chat/migrations")]
async fn it_may_end_at_any_point(pool: PgPool) {
    let cloud = Cloud::start().await;
    // The steps go through several rounds, however slow this computer is.
    let mut first = start(&cloud, &pool, settings()).await.unwrap();
    fill(&mut first).await;
    let began = Instant::now();
    first.round().await.unwrap();
    let slice = (began.elapsed() / 6).max(Duration::from_micros(400));
    drop(first);
    for step in 0..60 {
        let mut keeper = restart(&cloud, &pool, settings()).await;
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
        // Those that it noted, and perhaps never asked for, count for an hour.
        if step % 6 == 5 {
            later(&pool, timing().counts_for).await;
        }
        assert!(cloud.names().len() <= 3);
    }
    later(&pool, timing().counts_for).await;
    let mut keeper = restart(&cloud, &pool, settings()).await;
    for _ in 0..6 {
        keeper.round().await.unwrap();
    }
    let names = cloud.names();
    assert_eq!(names.len(), 1, "{names:?}");
    assert_eq!(computers(&pool).await, [(cloud.address(&names[0]), false)]);
    // Those that were noted and never asked for may come for all it knows.
    let there = "select count(*) from pool_machines where state not in ('asked', 'gone')";
    let there: i64 = sqlx::query_scalar(there).fetch_one(&pool).await.unwrap();
    assert_eq!(there, 1);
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

/// At the limit of a day every machine is gone, and that is when nobody gets a computer.
#[sqlx::test(migrations = "../chat/migrations")]
async fn the_alarm_rings_when_every_machine_is_gone(pool: PgPool) {
    const NONE_IS_FREE: &str = "no computer is free, and none is on its way";
    const SILENT: &str = "the program that makes the computers has done nothing for 20 minutes";
    let user = allow(&pool, "alarm").await;
    let cloud = Cloud::start().await;
    let mut keeper = start(&cloud, &pool, settings()).await.unwrap();
    fill(&mut keeper).await;
    assert_eq!(alarms(&pool, &user).await, [""; 0]);

    sqlx::query("update pool_days set dollars = 5")
        .execute(&pool)
        .await
        .unwrap();
    fill(&mut keeper).await;
    assert_eq!(notes(&pool).await, 0);
    assert_eq!(alarms(&pool, &user).await, [NONE_IS_FREE]);

    // And then it stops.
    sqlx::query("update pool_days set counted_at = now() - interval '5 hours'")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(alarms(&pool, &user).await, [SILENT, NONE_IS_FREE]);

    // Switched off on purpose, or never on.
    forbid(&pool, &user).await;
    assert_eq!(alarms(&pool, &user).await, [""; 0]);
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

    // The right app without the template of the settings.
    cloud.set(|state| state.add("computer-5"));
    let other = Settings {
        template: "00000000-0000-4000-8000-000000000000".into(),
        ..settings()
    };
    let mut keeper = restart(&cloud, &pool, other).await;
    assert!(matches!(keeper.round().await, Err(Error::Settings(_))));
    assert_eq!((cloud.deletions(), cloud.asked()), (0, 0));
    drop(keeper);

    // All is right, but the database is another program's, or lost: it notes none of them.
    let mut keeper = restart(&cloud, &pool, settings()).await;
    for _ in 0..2 {
        assert!(matches!(keeper.round().await, Err(Error::Unclear { .. })));
    }
    assert_eq!((cloud.deletions(), cloud.asked()), (0, 0));

    // Somebody deleted that one by hand. Later there is another: it may be anybody's.
    cloud.set(|state| state.vanish("computer-5"));
    fill(&mut keeper).await;
    let mut left = foreign;
    left.push("computer-1".into());
    left.sort();
    assert_eq!(cloud.names(), left);
    cloud.set(|state| state.add("computer-6"));
    assert!(matches!(keeper.round().await, Err(Error::Unclear { .. })));
    cloud.set(|state| state.vanish("computer-6"));
    // So may be one whose making was refused.
    take(&pool).await;
    cloud.set(|state| state.refusal = Some(platform::REFUSALS[4]));
    keeper.round().await.unwrap();
    cloud.set(|state| state.add("computer-2"));
    assert!(matches!(keeper.round().await, Err(Error::Unclear { .. })));
    cloud.set(|state| state.vanish("computer-2"));
    assert_eq!(cloud.names(), left);
    drop(keeper);

    // The template of the settings is a computer, so the real one would be one too many.
    cloud.set(|state| state.rename("template", "computer-9"));
    let other = Settings {
        template: cloud.uuid("computer-1"),
        ..settings()
    };
    for wrong in [other, settings()] {
        let mut keeper = restart(&cloud, &pool, wrong).await;
        assert!(matches!(keeper.round().await, Err(Error::Settings(_))));
    }
    assert!(cloud.has_template());
    assert_eq!(cloud.deletions(), 0);
    cloud.set(|state| state.rename("computer-9", "template"));

    // The database belongs to another app, which the platform may not show to this key.
    let other = "update pool_machines set app = 'other'";
    sqlx::query(other).execute(&pool).await.unwrap();
    let had = computers(&pool).await;
    let mut keeper = restart(&cloud, &pool, settings()).await;
    assert!(matches!(keeper.round().await, Err(Error::Settings(_))));
    assert_eq!(computers(&pool).await, had);
}

#[sqlx::test(migrations = "../chat/migrations")]
async fn one_program_works_at_a_time(pool: PgPool) {
    let cloud = Cloud::start().await;
    let first = start(&cloud, &pool, settings()).await.unwrap();
    assert!(start(&cloud, &pool, settings()).await.is_none());
    drop(first);
    restart(&cloud, &pool, settings()).await;
}

/// With the rights that the operator gives it, it works, and sees nothing of whose a computer is.
#[sqlx::test(migrations = "../chat/migrations")]
async fn its_database_user_sees_no_people(pool: PgPool) {
    let name = allow(&pool, "user").await;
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
    // All that there are, those of a later migration too.
    let others: Vec<String> = sqlx::query_scalar(
        "select tablename::text from pg_tables where schemaname = 'public' and tablename not like 'pool%'",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert!(others.iter().any(|table| table == "vaults"));
    for table in others {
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
    forbid(&pool, &name).await;
}
