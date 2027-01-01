//! Keeps blank computers (`services/computer`) ready for the chat service, and
//! deletes each that is used up, failed or lost.
//!
//! It goes by what the platform lists and what the database notes, and remembers
//! nothing that matters. So it may end at any point: the next round goes on.

mod platform;

use std::collections::HashMap;
use std::time::Duration;

use futures_util::future::join_all;
use reqwest::{Client, ClientBuilder, StatusCode};
use serde::Deserialize;
use sqlx::{Connection, PgConnection};
use tokio::time::Instant;

pub use platform::{API, Failure, Gateway, Machine, Platform};

/// Of the lock that lets one program work at a time.
const LOCK: i64 = 0x636f_6d70_7574_6572;
const ANSWER_TIME: Duration = Duration::from_secs(10);
/// The platform lists no more than 300 machines of an app, the newest.
const MOST: usize = 200;
/// So many visits in a row a used computer must not answer before it is deleted.
const TRIES: u32 = 3;

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    /// The app whose machines the computers are. It holds nothing else.
    pub app: String,
    /// The machine that new ones are made like, by its UUID. It is switched off, stays,
    /// and is never deleted.
    pub template: String,
    /// The compose hash of the release that the chat service accepts.
    pub release: String,
    /// The machines are named `<name>-<number>`. No other is ever deleted.
    pub name: String,
    /// How many blank ones wait. None, unless set.
    #[serde(default)]
    pub ready: usize,
    /// How many there may be, those in use included.
    pub max: usize,
    /// What they may cost in a day (UTC), and one costs in an hour.
    pub dollars_per_day: f64,
    pub dollars_per_hour: f64,
}

/// Times that tests shorten.
#[derive(Clone, Debug)]
pub struct Timing {
    /// From the wish for a machine until it answers.
    pub start_within: Duration,
    /// How long a note may name a machine that the platform does not list.
    pub noted_for: Duration,
    /// How long a blank one may not answer.
    pub silent_for: Duration,
    /// A used one switches itself off three minutes after its last run. This is a bit
    /// longer, as the platform tells of it only within the hour.
    pub off_after: Duration,
    /// After that its own switch-off must have failed, even if it still answers.
    pub stuck_after: Duration,
    /// How long there may be no free computer before it is an error in the log.
    pub none_for: Duration,
    /// Before it tries again to make one. It doubles with every failure.
    pub pause: Duration,
    pub longest_pause: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            start_within: Duration::from_secs(15 * 60),
            noted_for: Duration::from_secs(10 * 60),
            silent_for: Duration::from_secs(5 * 60),
            off_after: Duration::from_secs(4 * 60),
            stuck_after: Duration::from_secs(60 * 60),
            none_for: Duration::from_secs(10 * 60),
            pause: Duration::from_secs(10),
            longest_pause: Duration::from_secs(10 * 60),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Platform(#[from] Failure),
    #[error("the database: {0}")]
    Database(#[from] sqlx::Error),
    /// Then nothing is made or deleted.
    #[error("the settings do not fit the app: {0}")]
    Settings(&'static str),
}

pub struct Pool {
    settings: Settings,
    timing: Timing,
    platform: Platform,
    /// To see whether a computer answers.
    visitor: Client,
    /// The port in their addresses.
    port: u16,
    /// Holds the lock, so everything goes through it.
    database: PgConnection,
    /// Since when a computer has not answered, and how often.
    silent: HashMap<String, (Instant, u32)>,
    failures: u32,
    next_try: Instant,
    /// Since when nobody could have got a computer, or since the last word of that.
    none_since: Option<Instant>,
}

/// A machine as the database notes it.
#[derive(sqlx::FromRow)]
struct Note {
    name: String,
    age: f64,
    address: Option<String>,
}

/// A computer that the chat service has.
#[derive(sqlx::FromRow)]
struct Known {
    address: String,
    taken: bool,
    /// A run has it.
    in_use: bool,
    /// Since when no run has it, in Unix seconds, and how long that is.
    used_at: Option<f64>,
    unused_for: Option<f64>,
}

impl Settings {
    /// What cannot be meant.
    pub fn check(&self) -> Result<(), Error> {
        let is_hex = |text: &str, length| {
            text.len() == length && text.bytes().all(|byte| byte.is_ascii_hexdigit())
        };
        let wrong = if !is_hex(&self.app, 40) {
            "`app` is not an app ID"
        } else if !is_hex(&self.release, 64) {
            "`release` is not a compose hash"
        } else if self.template.is_empty() {
            "`template` is missing"
        } else if self.name.len() < 3 {
            "`name` is too short"
        } else if self.ready > self.max {
            "`ready` is more than `max`"
        } else if self.max > MOST {
            "`max` is more than the platform can list"
        } else if !(self.dollars_per_hour > 0.0 && self.dollars_per_day >= 0.0) {
            "a price is none"
        } else {
            return Ok(());
        };
        Err(Error::Settings(wrong))
    }

    fn is_template(&self, machine: &Machine) -> bool {
        machine.vm_uuid.as_ref() == Some(&self.template)
    }

    /// Whether this program could have given it its name.
    fn is_ours(&self, machine: &Machine) -> bool {
        let number = machine.name.strip_prefix(&self.name);
        let number = number.and_then(|rest| rest.strip_prefix('-'));
        number.is_some_and(|number| number.parse::<usize>().is_ok())
    }

    /// Whether the list is that of the app that these settings mean. If it is not, a
    /// wrong setting could delete what belongs to somebody else.
    fn fit(&self, listed: &[Machine]) -> Result<(), Error> {
        if listed
            .iter()
            .any(|one| one.app_id.as_ref() != Some(&self.app))
        {
            return Err(Error::Settings("the list has machines of another app"));
        }
        match listed.iter().find(|one| self.is_template(one)) {
            None => Err(Error::Settings("the app does not have the template")),
            // The setting may name one of them, and the real one is among the others.
            Some(template) if self.is_ours(template) => {
                Err(Error::Settings("the template has the name of a computer"))
            }
            Some(_) => Ok(()),
        }
    }
}

/// For `Pool::new`. Nothing is sent to a computer here, and it has no name that a
/// certificate could prove.
pub fn visitor() -> ClientBuilder {
    Client::builder()
        .tls_danger_accept_invalid_certs(true)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(ANSWER_TIME)
}

impl Pool {
    /// None if another program is at work.
    pub async fn new(
        settings: Settings,
        timing: Timing,
        platform: Platform,
        (visitor, port): (Client, u16),
        mut database: PgConnection,
    ) -> Result<Option<Self>, Error> {
        settings.check()?;
        let free: bool = sqlx::query_scalar("select pg_try_advisory_lock($1)")
            .bind(LOCK)
            .fetch_one(&mut database)
            .await?;
        Ok(free.then(|| Self {
            settings,
            timing,
            platform,
            visitor,
            port,
            database,
            silent: HashMap::new(),
            failures: 0,
            next_try: Instant::now(),
            none_since: None,
        }))
    }

    /// Compares what there is with what should be, and does what is missing.
    pub async fn round(&mut self) -> Result<(), Error> {
        let mut listed = self.platform.list().await?;
        self.settings.fit(&listed)?;
        self.add_unlisted(&mut listed).await?;
        let settings = self.settings.clone();
        let is_foreign = |one: &&Machine| !settings.is_ours(one) && !settings.is_template(one);
        for machine in listed.iter().filter(is_foreign) {
            tracing::warn!(machine.name, "not one of ours, it is left alone");
        }
        let machines: Vec<_> = listed.iter().filter(|one| settings.is_ours(one)).collect();
        let noted: bool = sqlx::query_scalar("select exists (select from pool_machines)")
            .fetch_one(&mut self.database)
            .await?;
        // A program with another database may have made them.
        if !noted && !machines.is_empty() {
            return Err(Error::Settings(
                "the app has computers, and this database knows of none",
            ));
        }
        let spent = self.count(machines.len()).await?;
        let wanted = match spent < settings.dollars_per_day {
            true => settings.ready,
            false => 0,
        };

        let mut notes = self.forget_gone(&listed).await?;
        let known: Vec<Known> = sqlx::query_as(
            "select address, taken, in_use, extract(epoch from used_at)::float8 as used_at,
               extract(epoch from now() - used_at)::float8 as unused_for
             from pool_computers",
        )
        .fetch_all(&mut self.database)
        .await?;
        let known: HashMap<_, _> = known
            .into_iter()
            .map(|one| (one.address.clone(), one))
            .collect();
        self.silent.retain(|address, _| known.contains_key(address));
        let answers = join_all(machines.iter().map(|machine| self.answers(machine))).await;

        // Those that wait already come first, so that they are the last to be too many.
        let mut order: Vec<_> = machines.iter().copied().zip(answers).collect();
        order.sort_by_key(|(machine, _)| {
            let note = notes.iter().find(|note| note.name == machine.name);
            note.is_none_or(|note| note.address.is_none())
        });
        let mut blank = 0;
        for (machine, answers) in order {
            let note = notes.iter().find(|note| note.name == machine.name);
            let Some(note) = note else {
                self.delete(&listed, machine, "nobody knows it").await?;
                continue;
            };
            let old = machine.compose_hash.as_ref() != Some(&settings.release);
            let Some(address) = &note.address else {
                let why = match () {
                    () if machine.is_over() => Some("it did not start"),
                    () if old => Some("it is of another release"),
                    () if blank >= wanted => Some("it is not needed"),
                    () if note.age > self.timing.start_within.as_secs_f64() => {
                        if !machine.is_leaving() {
                            self.failed();
                        }
                        Some("it did not answer in time")
                    }
                    () => None,
                };
                if let Some(why) = why {
                    self.delete(&listed, machine, why).await?;
                    continue;
                }
                blank += 1;
                if let (true, Some(host)) = (answers, machine.host()) {
                    self.hand_over(machine, &host).await?;
                }
                continue;
            };
            let Some(computer) = known.get(address) else {
                let why = "the chat service has it no more";
                self.delete(&listed, machine, why).await?;
                continue;
            };
            let (since, tries) = match answers {
                true => {
                    self.silent.remove(address);
                    (Instant::now(), 0)
                }
                false => {
                    let silent = self.silent.entry(address.clone());
                    let silent = silent.or_insert_with(|| (Instant::now(), 0));
                    silent.1 += 1;
                    *silent
                }
            };
            let why = if computer.taken {
                // Whatever the platform says, one that answers is not off yet.
                let unused = computer.unused_for.unwrap_or_default();
                let long = unused > self.timing.off_after.as_secs_f64();
                match () {
                    () if computer.in_use => None,
                    () if unused > self.timing.stuck_after.as_secs_f64() => {
                        Some("it did not switch itself off")
                    }
                    () if answers => None,
                    () if machine.is_off() => Some("it is used up"),
                    () if long && tries >= TRIES => Some("it is used up and silent"),
                    () => None,
                }
            } else {
                match () {
                    () if machine.is_over() => Some("it switched itself off"),
                    () if old => Some("it is of another release"),
                    () if since.elapsed() >= self.timing.silent_for => Some("it does not answer"),
                    () if blank >= wanted => Some("it is not needed"),
                    () => None,
                }
            };
            match why {
                // A run may have taken it since.
                Some(why) if self.take_back(computer).await? => {
                    self.delete(&listed, machine, why).await?;
                }
                None if !computer.taken => blank += 1,
                _ => {}
            }
        }

        self.tell_if_none_is_free(spent).await?;

        // One that is noted and not listed may still be on its way.
        let is_listed = |note: &Note| listed.iter().any(|one| one.name == note.name);
        notes.retain(|note| !is_listed(note));
        blank += notes.len();
        let mut all = machines.len() + notes.len();
        let mut numbers = 1..;
        while blank < wanted && all < settings.max && Instant::now() >= self.next_try {
            let names = numbers
                .by_ref()
                .map(|number| format!("{}-{number}", settings.name));
            let is_free = |name: &String| {
                let listed = listed.iter().any(|one| one.name == *name);
                !listed && !notes.iter().any(|note| note.name == *name)
            };
            let name = names.into_iter().find(is_free);
            let name = name.expect("there is always a next number");
            self.make(&name).await?;
            blank += 1;
            all += 1;
        }
        Ok(())
    }

    /// A list may lack a machine. So one is gone only when the platform says so of its
    /// UUID. An error there ends the round before anything is done.
    async fn add_unlisted(&mut self, listed: &mut Vec<Machine>) -> Result<(), Error> {
        let handed_over: Vec<(String, String)> = sqlx::query_as(
            "select name, machine from pool_machines where machine is not null order by name",
        )
        .fetch_all(&mut self.database)
        .await?;
        for (name, uuid) in handed_over {
            if listed.iter().any(|one| one.vm_uuid.as_ref() == Some(&uuid)) {
                continue;
            }
            if let Some(machine) = self.platform.find(&uuid).await? {
                tracing::warn!(name, "the list lacks a machine that is there");
                listed.push(machine);
            }
        }
        // That, too, has to be our app.
        self.settings.fit(listed)
    }

    /// Counts what the machines have cost since the last time, today. Whether they were
    /// on is not asked, so it is rather too much. Returns today's sum.
    async fn count(&mut self, machines: usize) -> Result<f64, Error> {
        let per_second = machines as f64 * self.settings.dollars_per_hour / 3600.0;
        let spent = sqlx::query_scalar(
            "insert into pool_days (day, dollars, counted_at)
             select (now() at time zone 'utc')::date, $1 * extract(epoch from now() - greatest(
               coalesce(max(counted_at), now()), date_trunc('day', now(), 'utc')))::float8, now() from pool_days
             on conflict (day) do update set
               dollars = pool_days.dollars + excluded.dollars, counted_at = excluded.counted_at
             returning dollars",
        )
        .bind(per_second)
        .fetch_one(&mut self.database)
        .await?;
        Ok(spent)
    }

    /// An error in the log, for an alarm: people ask for a computer and get none.
    async fn tell_if_none_is_free(&mut self, spent: f64) -> Result<(), Error> {
        let free = sqlx::query_scalar("select exists (select from pool_computers where not taken)")
            .fetch_one(&mut self.database)
            .await?;
        if free || self.settings.ready == 0 {
            self.none_since = None;
            return Ok(());
        }
        let since = *self.none_since.get_or_insert_with(Instant::now);
        if since.elapsed() >= self.timing.none_for {
            let limit = self.settings.dollars_per_day;
            tracing::error!(spent, limit, self.failures, "no computer has been free");
            self.none_since = Some(Instant::now());
        }
        Ok(())
    }

    /// Removes the notes, and the computers, of machines that are gone. Returns the
    /// other notes.
    async fn forget_gone(&mut self, listed: &[Machine]) -> Result<Vec<Note>, Error> {
        let notes: Vec<Note> = sqlx::query_as(
            "select name, extract(epoch from now() - made_at)::float8 as age, address
             from pool_machines order by name",
        )
        .fetch_all(&mut self.database)
        .await?;
        let mut left = Vec::new();
        for note in notes {
            let is_listed = listed.iter().any(|machine| machine.name == note.name);
            let on_its_way =
                note.address.is_none() && note.age <= self.timing.noted_for.as_secs_f64();
            if is_listed || on_its_way {
                left.push(note);
                continue;
            }
            if let Some(address) = &note.address {
                sqlx::query("delete from pool_computers where address = $1")
                    .bind(address)
                    .execute(&mut self.database)
                    .await?;
            }
            self.forget(&note.name).await?;
        }
        Ok(left)
    }

    async fn forget(&mut self, name: &str) -> Result<(), Error> {
        sqlx::query("delete from pool_machines where name = $1")
            .bind(name)
            .execute(&mut self.database)
            .await?;
        Ok(())
    }

    /// Whether the supervisor of this machine is there. It refuses whoever is not its
    /// owner.
    async fn answers(&self, machine: &Machine) -> bool {
        let Some(host) = machine.host() else {
            return false;
        };
        let url = format!("https://{host}:{}/v1/claim", self.port);
        let answer = self.visitor.get(url).send().await;
        answer.is_ok_and(|answer| answer.status() == StatusCode::UNAUTHORIZED)
    }

    /// Gives the chat service a new computer.
    async fn hand_over(&mut self, machine: &Machine, host: &str) -> Result<(), Error> {
        let address = format!("{host}:{}", self.port);
        let mut change = self.database.begin().await?;
        sqlx::query("update pool_machines set address = $2, machine = $3 where name = $1")
            .bind(&machine.name)
            .bind(&address)
            .bind(&machine.vm_uuid)
            .execute(&mut *change)
            .await?;
        sqlx::query("insert into pool_computers (address) values ($1) on conflict do nothing")
            .bind(&address)
            .execute(&mut *change)
            .await?;
        change.commit().await?;
        self.failures = 0;
        tracing::info!(machine.name, "a computer is ready");
        Ok(())
    }

    /// Takes a computer from the chat service. If a run has taken it since, it stays,
    /// and this returns false.
    async fn take_back(&mut self, computer: &Known) -> Result<bool, Error> {
        let gone = sqlx::query(
            "delete from pool_computers where address = $1 and taken = $2 and not in_use
             and extract(epoch from used_at)::float8 is not distinct from $3",
        )
        .bind(&computer.address)
        .bind(computer.taken)
        .bind(computer.used_at)
        .execute(&mut self.database)
        .await?;
        Ok(gone.rows_affected() == 1)
    }

    /// The only place that deletes a machine. Its note goes when the platform no longer
    /// lists it.
    async fn delete(&self, listed: &[Machine], machine: &Machine, why: &str) -> Result<(), Error> {
        self.settings.fit(listed)?;
        if !self.settings.is_ours(machine) {
            return Err(Error::Settings("this machine is not one of ours"));
        }
        // The platform may take a while. To ask again does no harm.
        if !machine.is_leaving() {
            tracing::info!(machine.name, why, "deletes a machine");
        }
        match self.platform.delete(&machine.id).await {
            Ok(()) => {}
            // The others are not to wait for it. The next round tries again.
            Err(failure) => tracing::warn!(machine.name, %failure, "it was not deleted"),
        }
        Ok(())
    }

    async fn make(&mut self, name: &str) -> Result<(), Error> {
        // First, so that it is never made without a note.
        sqlx::query("insert into pool_machines (name) values ($1)")
            .bind(name)
            .execute(&mut self.database)
            .await?;
        match self.platform.make(name, &self.settings.release).await {
            Ok(()) => tracing::info!(name, "makes a machine"),
            Err(failure) => {
                tracing::warn!(name, %failure, "no machine was made");
                self.failed();
                if matches!(failure, Failure::Refused(..)) {
                    self.forget(name).await?;
                }
            }
        }
        Ok(())
    }

    fn failed(&mut self) {
        let pause = self.timing.pause * 2u32.pow(self.failures.min(10));
        self.next_try = Instant::now() + pause.min(self.timing.longest_pause);
        self.failures += 1;
    }
}
