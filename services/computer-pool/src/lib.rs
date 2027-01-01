//! Keeps blank computers (`services/computer`) ready for the chat service, and
//! deletes each that is used up, failed or lost.
//!
//! Every machine has one row with one state in the database: asked, made, given,
//! retiring, gone. A state is written down before the platform is asked for what it
//! means. So this may end at any point: the next round goes on from there.

mod platform;

use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
use std::time::Duration;

use futures_util::future::join_all;
use futures_util::{StreamExt, TryStreamExt, stream};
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
/// What one round asks of the platform at most. Each of these may take two minutes, and
/// what comes after them is to have its turn.
const DELETIONS: usize = 4;
const MAKES: usize = 3;
const QUESTIONS: usize = 8;
/// So many failures within `Timing::failures_within` are an alarm.
const MANY_FAILURES: i64 = 5;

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
    /// How long one that may have been made is waited for, before another is made in its
    /// place.
    pub comes_within: Duration,
    /// How long it still counts for `max`. It may come even later: then it is known, and
    /// goes if it is one too many.
    pub counts_for: Duration,
    /// How long a blank one may not answer.
    pub silent_for: Duration,
    /// A blank one switches itself off after a day. If it ends before this, it failed.
    pub blank_for: Duration,
    /// A used one switches itself off three minutes after its last run. This is a bit
    /// longer, as the platform tells of it only within the hour.
    pub off_after: Duration,
    /// After that its own switch-off must have failed, even if it still answers.
    pub stuck_after: Duration,
    /// After its deletion was asked for, before it is asked for again. It doubles each
    /// time, up to `longest_pause`.
    pub delete_again: Duration,
    /// How long one may be on its way out before that is an error in the log.
    pub gone_within: Duration,
    /// How long there may be no free computer before it is an error in the log, and how
    /// often an error is repeated there.
    pub none_for: Duration,
    /// After a failure, before it tries again to make one. It doubles with every other
    /// failure in the time of `failures_within`, whatever went well meanwhile.
    pub pause: Duration,
    pub longest_pause: Duration,
    pub failures_within: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            start_within: Duration::from_secs(15 * 60),
            comes_within: Duration::from_secs(10 * 60),
            counts_for: Duration::from_secs(60 * 60),
            silent_for: Duration::from_secs(5 * 60),
            blank_for: Duration::from_secs(23 * 60 * 60),
            off_after: Duration::from_secs(4 * 60),
            stuck_after: Duration::from_secs(60 * 60),
            delete_again: Duration::from_secs(60),
            gone_within: Duration::from_secs(30 * 60),
            none_for: Duration::from_secs(10 * 60),
            pause: Duration::from_secs(10),
            longest_pause: Duration::from_secs(10 * 60),
            failures_within: Duration::from_secs(60 * 60),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Platform(#[from] Failure),
    #[error("the database: {0}")]
    Database(#[from] sqlx::Error),
    /// Then nothing is made, given or deleted.
    #[error("the settings do not fit the app: {0}")]
    Settings(&'static str),
    /// The same, until somebody has looked.
    #[error("which machine is which is not clear: {why}: {name}")]
    Unclear { why: &'static str, name: String },
}

/// Where a machine is reached: host and port.
pub type Address = Box<dyn Fn(&Machine) -> Option<String> + Send + Sync>;

pub struct Pool {
    settings: Settings,
    timing: Timing,
    platform: Platform,
    /// To see whether a computer answers.
    visitor: Client,
    address: Address,
    /// Holds the lock, so everything goes through it.
    database: PgConnection,
    /// Since when a computer has not answered, and how often.
    silent: HashMap<String, (Instant, u32)>,
    /// Since when nobody could have got a computer, or since the last word of that.
    none_since: Option<Instant>,
    told_of_failures: Option<Instant>,
    told_of_leftovers: Option<Instant>,
    drained: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, sqlx::Type)]
#[sqlx(type_name = "text", rename_all = "lowercase")]
enum State {
    Asked,
    Made,
    Given,
    Retiring,
    Gone,
}

/// A machine as the database notes it.
#[derive(sqlx::FromRow)]
struct Note {
    number: i64,
    name: String,
    state: State,
    /// Since it was asked for, in seconds.
    age: f64,
    machine: Option<String>,
    /// The platform's own id, if it was listed before it had a UUID.
    platform_id: Option<String>,
    address: Option<String>,
}

impl Note {
    /// What the platform finds it by.
    fn id(&self) -> Option<&str> {
        self.machine.as_deref().or(self.platform_id.as_deref())
    }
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

/// Why a machine goes, and whether that is a failure.
type Why = (&'static str, bool);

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
        } else if self.name.len() < 3 || self.name.len() > 40 {
            "`name` is too short or too long"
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

    /// Whether its name has the form of those that this program gives.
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
        (visitor, address): (Client, Address),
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
            address,
            database,
            silent: HashMap::new(),
            none_since: None,
            told_of_failures: None,
            told_of_leftovers: None,
            drained: false,
        }))
    }

    /// Compares what there is with what should be, and does what is missing.
    pub async fn round(&mut self) -> Result<(), Error> {
        let listed = self.platform.list().await?;
        self.settings.fit(&listed)?;
        // Up to here and in `identify` nothing is changed, so an error there stops all.
        let machines = self.identify(listed).await?;
        let spent = self.count(machines.len()).await?;
        let wanted = match spent < self.settings.dollars_per_day {
            true => self.settings.ready,
            false => 0,
        };
        let mut blank = self.sort_out(&machines, wanted).await?;
        self.delete(&machines).await?;
        self.tell_if_none_is_free(spent).await?;

        let seconds = |time: Duration| time.as_secs_f64();
        let (coming, mut all): (i64, i64) = sqlx::query_as(
            "select count(*) filter (where state = 'asked' and platform_id is null and asked_at > now() - make_interval(secs => $1)),
               count(*) filter (where state in ('made', 'given', 'retiring') or platform_id is not null and state = 'asked'
                 or state = 'asked' and asked_at > now() - make_interval(secs => $2))
             from pool_machines",
        )
        .bind(seconds(self.timing.comes_within))
        .bind(seconds(self.timing.counts_for))
        .fetch_one(&mut self.database)
        .await?;
        blank += coming as usize;
        let drained = self.settings.ready == 0 && all == 0;
        if drained && !self.drained {
            tracing::info!("drained: no computer is left");
        }
        self.drained = drained;
        for _ in 0..MAKES {
            if blank >= wanted || all >= self.settings.max as i64 || !self.may_try().await? {
                break;
            }
            self.make().await?;
            blank += 1;
            all += 1;
        }
        sqlx::query("delete from pool_machines where gone_at < now() - interval '2 days'")
            .execute(&mut self.database)
            .await?;
        Ok(())
    }

    async fn notes(&mut self) -> Result<Vec<Note>, Error> {
        let notes = sqlx::query_as(
            "select number, name, state, extract(epoch from now() - asked_at)::float8 as age,
               machine, platform_id, address
             from pool_machines order by number",
        );
        Ok(notes.fetch_all(&mut self.database).await?)
    }

    /// Which machine is which. One is known by its UUID, or by the platform's own id until
    /// it has one. Its name counts only once: for one that was asked for, and of which
    /// neither is known yet. If that leaves anything open, this is an error, and nothing
    /// is changed: a machine that nobody noted may be somebody else's, or this is not its
    /// database.
    ///
    /// Returns the machines that there are, by their numbers.
    async fn identify(&mut self, listed: Vec<Machine>) -> Result<HashMap<i64, Machine>, Error> {
        let elsewhere: bool = sqlx::query_scalar(
            "select exists (select from pool_machines where app <> $1 and state in ('made', 'given', 'retiring'))",
        )
        .bind(&self.settings.app)
        .fetch_one(&mut self.database)
        .await?;
        if elsewhere {
            return Err(Error::Settings("the database has machines of another app"));
        }
        let notes = self.notes().await?;
        let unclear = |why, machine: &Machine| {
            let name = machine.name.clone();
            Err(Error::Unclear { why, name })
        };
        let (mut machines, mut came, mut names) = (HashMap::new(), Vec::new(), HashSet::new());
        let mut back = Vec::new();
        let by_id: HashMap<_, _> = notes
            .iter()
            .flat_map(|note| {
                [
                    (note.machine.as_ref(), note),
                    (note.platform_id.as_ref(), note),
                ]
            })
            .filter_map(|(id, note)| Some((id?, note)))
            .collect();
        for machine in listed {
            if self.settings.is_template(&machine) {
                continue;
            }
            let uuid = machine.vm_uuid.as_ref();
            let known = uuid.and_then(|uuid| by_id.get(uuid));
            if let Some(note) = known.or_else(|| by_id.get(&machine.id)) {
                if note.name != machine.name {
                    tracing::warn!(note.name, now = machine.name, "a machine has another name");
                }
                if note.state == State::Gone {
                    back.push(note.number);
                }
                if note.machine.is_none() && uuid.is_some() {
                    came.push((note.number, uuid.cloned(), None));
                }
                machines.insert(note.number, machine);
                continue;
            }
            let Some(note) = notes.iter().find(|note| note.name == machine.name) else {
                if self.settings.is_ours(&machine) {
                    return unclear("nobody noted this machine", &machine);
                }
                tracing::warn!(machine.name, "not one of ours, it is left alone");
                continue;
            };
            if note.id().is_some() || !names.insert(machine.name.clone()) {
                return unclear("two machines have had this name", &machine);
            }
            if note.state != State::Asked {
                return unclear("the platform had refused to make this machine", &machine);
            }
            // Without a UUID it is about to be made, or that has failed.
            let id = uuid.is_none().then(|| machine.id.clone());
            came.push((note.number, uuid.cloned(), id));
            machines.insert(note.number, machine);
        }

        // A list may lack a machine. So one is gone only when the platform says so of its
        // UUID or id.
        let lacking = notes
            .iter()
            .filter(|note| note.state != State::Gone && !machines.contains_key(&note.number));
        let lacking = lacking.filter_map(|note| Some((note, note.id()?)));
        let platform = &self.platform;
        let found: Vec<Option<(&Note, Option<Machine>)>> = stream::iter(lacking)
            .map(|(note, id)| async move {
                match platform.find(id).await {
                    Ok(machine) => Ok(Some((note, machine))),
                    // The others need not wait for what becomes of this one.
                    Err(failure) if note.state == State::Retiring => {
                        tracing::warn!(note.name, %failure, "whether it is gone is not known");
                        Ok(None)
                    }
                    Err(failure) => Err(failure),
                }
            })
            .buffer_unordered(QUESTIONS)
            .try_collect()
            .await?;
        let mut gone = Vec::new();
        for (note, machine) in found.into_iter().flatten() {
            let Some(machine) = machine else {
                gone.push(note);
                continue;
            };
            if machine.app_id.as_ref() != Some(&self.settings.app)
                || ![machine.vm_uuid.as_deref(), Some(&machine.id)].contains(&note.id())
            {
                return unclear("the platform answers with another machine", &machine);
            }
            tracing::warn!(note.name, "the list lacks a machine that is there");
            machines.insert(note.number, machine);
        }

        let mut change = self.database.begin().await?;
        for (number, uuid, id) in came {
            sqlx::query(
                "update pool_machines set machine = $2, platform_id = coalesce($3, platform_id),
                   state = case when state = 'asked' and $2 is not null then 'made' else state end
                 where number = $1",
            )
            .bind(number)
            .bind(uuid)
            .bind(id)
            .execute(&mut *change)
            .await?;
        }
        // It was not gone after all.
        sqlx::query(
            "update pool_machines set state = 'retiring', retired_at = now(), gone_at = null where number = any($1)",
        )
        .bind(back)
        .execute(&mut *change)
        .await?;
        for note in gone {
            tracing::info!(note.name, "a machine is gone");
            sqlx::query("delete from pool_computers where address = $1")
                .bind(&note.address)
                .execute(&mut *change)
                .await?;
            // One that was never ready did not just end.
            sqlx::query(
                "update pool_machines set gone_at = now(), state = 'gone',
                   failed_at = case when state in ('asked', 'made') then now() else failed_at end where number = $1",
            )
            .bind(note.number)
            .execute(&mut *change)
            .await?;
        }
        change.commit().await?;
        Ok(machines)
    }

    /// Gives the new ones that answer to the chat service, and retires those that are no
    /// good, used up or too many. Returns how many wait or will.
    async fn sort_out(
        &mut self,
        machines: &HashMap<i64, Machine>,
        wanted: usize,
    ) -> Result<usize, Error> {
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
        let notes = self.notes().await?;
        let mut there: Vec<(Note, &Machine)> = notes
            .into_iter()
            .filter(|note| matches!(note.state, State::Asked | State::Made | State::Given))
            .filter_map(|note| {
                let machine = machines.get(&note.number)?;
                Some((note, machine))
            })
            .collect();
        // Those that wait already come first, so that they are the last to be too many.
        there.sort_by_key(|(note, _)| (Reverse(note.state), note.number));
        let answers = join_all(there.iter().map(|(_, machine)| self.answers(machine))).await;

        let mut blank = 0;
        for ((note, machine), answers) in there.iter().zip(answers) {
            let old = machine.compose_hash.as_ref() != Some(&self.settings.release);
            let too_many = blank >= wanted;
            if note.state != State::Given {
                let why = self.why_new(note, machine, old, too_many);
                if let Some(why) = why {
                    self.retire(note, None, why).await?;
                    continue;
                }
                blank += 1;
                if let (true, Some(address)) = (answers, (self.address)(machine)) {
                    self.give(note, &address).await?;
                }
                continue;
            }
            let address = note.address.as_deref().unwrap_or_default();
            let Some(computer) = known.get(address) else {
                // If it refused a blank one, it noted that as a failure.
                let why = ("the chat service has it no more", false);
                self.retire(note, None, why).await?;
                continue;
            };
            let (since, tries) = self.silence(address, answers);
            let early = note.age < self.timing.blank_for.as_secs_f64();
            let why = match computer.taken {
                true => self
                    .why_used(computer, machine, answers, tries)
                    .map(|why| (why, false)),
                false => match () {
                    () if machine.is_over() || machine.is_leaving() => Some(("it is off", early)),
                    () if old => Some(("it is of another release", false)),
                    () if since.elapsed() >= self.timing.silent_for => {
                        Some(("it does not answer", early))
                    }
                    () if too_many => Some(("it is not needed", false)),
                    () => None,
                },
            };
            match why {
                // A run may have taken it since.
                Some(why) => self.retire(note, Some(computer), why).await?,
                None if !computer.taken => blank += 1,
                None => {}
            }
        }
        Ok(blank)
    }

    /// Why one that the chat service does not have yet has to go.
    fn why_new(&self, note: &Note, machine: &Machine, old: bool, too_many: bool) -> Option<Why> {
        match () {
            () if machine.is_leaving() => Some(("somebody deletes it", false)),
            () if machine.is_over() => Some(("it did not start", true)),
            () if old => Some(("it is of another release", false)),
            () if too_many => Some(("it is not needed", false)),
            () if note.age > self.timing.start_within.as_secs_f64() => {
                Some(("it did not answer in time", true))
            }
            () => None,
        }
    }

    /// Why one that somebody has had has to go. Whatever the platform says, one that
    /// answers is not off yet.
    fn why_used(
        &self,
        computer: &Known,
        machine: &Machine,
        answers: bool,
        tries: u32,
    ) -> Option<&'static str> {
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
    }

    /// Since when this one has not answered, and how often.
    fn silence(&mut self, address: &str, answers: bool) -> (Instant, u32) {
        if answers {
            self.silent.remove(address);
            return (Instant::now(), 0);
        }
        let silent = self.silent.entry(address.to_owned());
        let silent = silent.or_insert_with(|| (Instant::now(), 0));
        silent.1 += 1;
        *silent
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
            tracing::error!(spent, limit, "no computer has been free");
            self.none_since = Some(Instant::now());
        }
        Ok(())
    }

    /// Whether the supervisor of this machine is there. It refuses whoever is not its
    /// owner.
    async fn answers(&self, machine: &Machine) -> bool {
        let Some(address) = (self.address)(machine) else {
            return false;
        };
        let url = format!("https://{address}/v1/claim");
        let answer = self.visitor.get(url).send().await;
        answer.is_ok_and(|answer| answer.status() == StatusCode::UNAUTHORIZED)
    }

    /// Gives the chat service a new computer.
    async fn give(&mut self, note: &Note, address: &str) -> Result<(), Error> {
        let mut change = self.database.begin().await?;
        sqlx::query("update pool_machines set state = 'given', address = $2 where number = $1")
            .bind(note.number)
            .bind(address)
            .execute(&mut *change)
            .await?;
        sqlx::query("insert into pool_computers (address) values ($1) on conflict do nothing")
            .bind(address)
            .execute(&mut *change)
            .await?;
        change.commit().await?;
        tracing::info!(note.name, "a computer is ready");
        Ok(())
    }

    /// From here on a machine is only to be deleted, whatever is wanted later. The chat
    /// service loses it in the same step. If a run has taken it since, it stays.
    async fn retire(
        &mut self,
        note: &Note,
        computer: Option<&Known>,
        (why, failed): Why,
    ) -> Result<(), Error> {
        let mut change = self.database.begin().await?;
        if let Some(computer) = computer {
            let taken_back = sqlx::query(
                "delete from pool_computers where address = $1 and taken = $2 and not in_use
                 and extract(epoch from used_at)::float8 is not distinct from $3",
            )
            .bind(&computer.address)
            .bind(computer.taken)
            .bind(computer.used_at)
            .execute(&mut *change)
            .await?;
            if taken_back.rows_affected() != 1 {
                return Ok(());
            }
        }
        sqlx::query(
            "update pool_machines set state = 'retiring', retired_at = now(),
               failed_at = case when $2 then now() else failed_at end where number = $1",
        )
        .bind(note.number)
        .bind(failed)
        .execute(&mut *change)
        .await?;
        change.commit().await?;
        tracing::info!(note.name, why, "a machine is to go");
        Ok(())
    }

    /// The only place that deletes machines: those that are retiring, by their UUIDs, a
    /// few in each round, and first those whose turn is longest ago. The platform may have
    /// begun and given up, whatever it lists, so each is asked for again until it is gone.
    async fn delete(&mut self, machines: &HashMap<i64, Machine>) -> Result<(), Error> {
        self.tell_of_leftovers().await?;
        let retiring: Vec<(i64, String, String)> = sqlx::query_as(
            "select number, name, coalesce(machine, platform_id) from pool_machines
             where state = 'retiring' and (tried_at is null or now() - tried_at >=
               least(greatest(tried_at - retired_at, make_interval(secs => $1)), make_interval(secs => $2)))
             order by tried_at nulls first, number",
        )
        .bind(self.timing.delete_again.as_secs_f64())
        .bind(self.timing.longest_pause.as_secs_f64())
        .fetch_all(&mut self.database)
        .await?;
        let turn: Vec<_> = retiring
            .into_iter()
            .filter(|(number, ..)| machines.contains_key(number))
            .take(DELETIONS)
            .collect();
        let numbers: Vec<_> = turn.iter().map(|(number, ..)| *number).collect();
        sqlx::query("update pool_machines set tried_at = clock_timestamp() where number = any($1)")
            .bind(numbers)
            .execute(&mut self.database)
            .await?;
        let platform = &self.platform;
        join_all(turn.iter().map(|(_, name, id)| async move {
            match platform.delete(id).await {
                Ok(()) => tracing::info!(name, "deletes a machine"),
                Err(failure) => tracing::warn!(name, %failure, "it was not deleted"),
            }
        }))
        .await;
        Ok(())
    }

    /// An error in the log, for an alarm: these cost money until somebody removes them.
    async fn tell_of_leftovers(&mut self) -> Result<(), Error> {
        let names: Vec<String> = sqlx::query_scalar(
            "select name from pool_machines
             where state = 'retiring' and retired_at < now() - make_interval(secs => $1) order by number",
        )
        .bind(self.timing.gone_within.as_secs_f64())
        .fetch_all(&mut self.database)
        .await?;
        let told = self.told_of_leftovers;
        if !names.is_empty() && told.is_none_or(|told| told.elapsed() >= self.timing.none_for) {
            tracing::error!(?names, "the platform does not delete these machines");
            self.told_of_leftovers = Some(Instant::now());
        }
        Ok(())
    }

    /// Whether the last failure is long enough ago. They are counted in the database, so
    /// that neither a new start nor a success in between lets it go on at full speed.
    async fn may_try(&mut self) -> Result<bool, Error> {
        let (failures, since): (i64, Option<f64>) = sqlx::query_as(
            "select count(*), extract(epoch from clock_timestamp() - max(failed_at))::float8
             from pool_machines where failed_at > now() - make_interval(secs => $1)",
        )
        .bind(self.timing.failures_within.as_secs_f64())
        .fetch_one(&mut self.database)
        .await?;
        let Some(since) = since else {
            return Ok(true);
        };
        let told = self.told_of_failures;
        if failures >= MANY_FAILURES
            && told.is_none_or(|told| told.elapsed() >= self.timing.none_for)
        {
            let release = &self.settings.release;
            tracing::error!(failures, release, "one computer after the other fails");
            self.told_of_failures = Some(Instant::now());
        }
        let pause = self.timing.pause * 2u32.pow((failures - 1).clamp(0, 10) as u32);
        Ok(since >= pause.min(self.timing.longest_pause).as_secs_f64())
    }

    async fn make(&mut self) -> Result<(), Error> {
        // First, so that it is never made without a note.
        let (number, name): (i64, String) = sqlx::query_as(
            "with next as (select nextval('pool_numbers') as number)
             insert into pool_machines (number, name, app) select number, $1 || '-' || number, $2 from next
             returning number, name",
        )
        .bind(&self.settings.name)
        .bind(&self.settings.app)
        .fetch_one(&mut self.database)
        .await?;
        let made = self.platform.make(&name, &self.settings.release).await;
        let change = match made {
            Ok(Some(uuid)) => {
                tracing::info!(name, "makes a machine");
                sqlx::query(
                    "update pool_machines set state = 'made', machine = $2 where number = $1",
                )
                .bind(number)
                .bind(uuid)
            }
            Ok(None) => return Ok(()),
            Err(failure) => {
                tracing::warn!(name, %failure, "no machine was made");
                // Only a refusal says that there is none. Else its name may still come.
                let refused = matches!(failure, Failure::Refused(..));
                sqlx::query(
                    "update pool_machines set failed_at = now(),
                       state = case when $2 then 'gone' else state end,
                       gone_at = case when $2 then now() end where number = $1",
                )
                .bind(number)
                .bind(refused)
            }
        };
        change.execute(&mut self.database).await?;
        Ok(())
    }
}
