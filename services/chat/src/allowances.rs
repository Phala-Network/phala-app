//! What the holders of one vault may take of what everybody shares on this
//! instance. Without that, one of them could keep all others from being served.
//!
//! A request counts for the access secret it shows, or else for its sign-in key, and
//! not for its person: whoever stole a sign-in key may make vaults of their own, and
//! nothing tells them from the owner. So a person may take more the more they have of
//! either, like somebody with several accounts. What nobody can exceed is the
//! instance's own total, and the more of it is in use, the less one allowance may hold.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::Duration;

use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::time::timeout;

use crate::error::{Error, ErrorKind, Result};
use crate::registry::ActiveRun;

const MIB: usize = 1024 * 1024;
/// Memory is counted in these units.
const UNIT: usize = 1024;
/// Requests at work. Each has one connection to the database at most.
const TURNS: usize = 3;
const TURN_WAIT: Duration = Duration::from_secs(10);
/// Those active now.
const RUNS: usize = 4;
/// The same of runs with a limit of their own, which take no place from the others.
const LIMITED_RUNS: usize = 4;
/// How long one of them may wait for the place of another that yields.
const PLACE_WAIT: Duration = Duration::from_secs(2);
/// For runs and those who follow them, and for answers on their way.
const RUN_BYTES: usize = 512 * MIB;
const ANSWER_BYTES: usize = 128 * MIB;

fn units(bytes: usize) -> usize {
    bytes.div_ceil(UNIT)
}

/// So much memory, and how much of it is left.
pub struct Budget {
    left: Arc<Semaphore>,
    units: usize,
}

impl Budget {
    pub fn new(bytes: usize) -> Self {
        let units = units(bytes);
        Self {
            left: Arc::new(Semaphore::new(units)),
            units,
        }
    }

    /// Nothing if there is not as much left.
    pub fn take(&self, bytes: usize) -> Option<Room> {
        let units = u32::try_from(units(bytes)).ok()?;
        let taken = self.left.clone().try_acquire_many_owned(units);
        taken.ok().map(Room)
    }

    fn left(&self) -> usize {
        self.left.available_permits()
    }

    fn used(&self) -> usize {
        self.units - self.left()
    }
}

/// A share of a budget, given back when dropped.
pub struct Room(OwnedSemaphorePermit);

impl Room {
    pub fn grow(&mut self, more: Room) {
        self.0.merge(more.0);
    }

    /// What it lacks to hold this much.
    pub fn missing(&self, bytes: usize) -> usize {
        bytes.saturating_sub(self.0.num_permits() * UNIT)
    }

    /// Keeps this much and gives the rest back.
    pub fn shrink(&mut self, bytes: usize) {
        let spare = self.0.num_permits().saturating_sub(units(bytes));
        drop(self.0.split(spare));
    }
}

/// The same memory, counted for its allowance and for the instance.
pub struct Rooms {
    own: Room,
    shared: Room,
}

/// Why there is no room.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Full {
    /// The allowance is used up.
    Own,
    /// The instance is, or it would keep less for all others than this allowance holds.
    Instance,
}

impl From<Full> for Error {
    fn from(full: Full) -> Self {
        let kind = match full {
            Full::Own => ErrorKind::RateLimit,
            Full::Instance => ErrorKind::Service,
        };
        Self::from(kind).retry_after(5)
    }
}

impl Rooms {
    /// Nobody may hold more than is left after them (a "dynamic threshold", as
    /// switches share their buffers). So whoever holds most is refused first, and
    /// something is always left for who holds little.
    pub fn take(own: &Budget, shared: &Budget, bytes: usize) -> Result<Self, Full> {
        let rooms = Self {
            own: own.take(bytes).ok_or(Full::Own)?,
            shared: shared.take(bytes).ok_or(Full::Instance)?,
        };
        if own.used() > shared.left() {
            return Err(Full::Instance);
        }
        Ok(rooms)
    }

    pub fn grow(&mut self, more: Self) {
        self.own.grow(more.own);
        self.shared.grow(more.shared);
    }

    /// What they lack to hold this much.
    pub fn missing(&self, bytes: usize) -> usize {
        self.own.missing(bytes)
    }

    /// Keeps this much and gives the rest back.
    pub fn shrink(&mut self, bytes: usize) {
        self.own.shrink(bytes);
        self.shared.shrink(bytes);
    }
}

/// The own part of each budget. Whatever is taken of it goes together with the
/// allowance, which would else begin anew.
pub struct Allowance {
    turns: Arc<Semaphore>,
    runs: Arc<Semaphore>,
    limited_runs: Arc<Semaphore>,
    /// Those of them that yield, the oldest first.
    yielding: Mutex<Vec<Weak<ActiveRun>>>,
    looks: AtomicU64,
    pub run_bytes: Budget,
    pub answer_bytes: Budget,
}

impl Default for Allowance {
    fn default() -> Self {
        Self {
            turns: Arc::new(Semaphore::new(TURNS)),
            runs: Arc::new(Semaphore::new(RUNS)),
            limited_runs: Arc::new(Semaphore::new(LIMITED_RUNS)),
            yielding: Mutex::default(),
            looks: AtomicU64::new(0),
            run_bytes: Budget::new(RUN_BYTES),
            answer_bytes: Budget::new(ANSWER_BYTES),
        }
    }
}

/// Held by a request while it is at work.
pub struct Turn {
    _place: OwnedSemaphorePermit,
    _allowance: Arc<Allowance>,
}

impl Allowance {
    /// Waits until fewer of its requests are at work.
    pub async fn turn(self: &Arc<Self>) -> Result<Turn> {
        match timeout(TURN_WAIT, self.turns.clone().acquire_owned()).await {
            Ok(Ok(place)) => Ok(Turn {
                _place: place,
                _allowance: self.clone(),
            }),
            _ => Err(Error::from(ErrorKind::RateLimit).retry_after(5)),
        }
    }

    /// Notes that somebody looks at one of its devices.
    pub fn look(&self) {
        self.looks.fetch_add(1, Ordering::Relaxed);
    }

    /// How many requests have come from a device that somebody looks at.
    pub fn looks(&self) -> u64 {
        self.looks.load(Ordering::Relaxed)
    }

    /// A place for one more run.
    pub fn run(&self) -> Result<OwnedSemaphorePermit> {
        let place = self.runs.clone().try_acquire_owned();
        place.map_err(|_| ErrorKind::Busy.into())
    }

    /// The same for one with a limit of its own. Where all places are taken, a run that
    /// yields ends for one that does not.
    pub async fn limited_run(&self, yields: bool) -> Result<OwnedSemaphorePermit> {
        let places = &self.limited_runs;
        if let Ok(place) = places.clone().try_acquire_owned() {
            return Ok(place);
        }
        let Some(run) = (!yields).then(|| self.oldest_yielding()).flatten() else {
            return Err(ErrorKind::Busy.into());
        };
        run.stop.cancel();
        match timeout(PLACE_WAIT, places.clone().acquire_owned()).await {
            Ok(Ok(place)) => Ok(place),
            _ => Err(ErrorKind::Busy.into()),
        }
    }

    pub fn note_yielding(&self, run: &Arc<ActiveRun>) {
        self.yielding().push(Arc::downgrade(run));
    }

    fn oldest_yielding(&self) -> Option<Arc<ActiveRun>> {
        let mut yielding = self.yielding();
        (!yielding.is_empty()).then(|| yielding.remove(0).upgrade())?
    }

    /// Those that have not ended.
    fn yielding(&self) -> MutexGuard<'_, Vec<Weak<ActiveRun>>> {
        let mut yielding = self.yielding.lock().expect("the lock is never poisoned");
        yielding.retain(|run| run.upgrade().is_some_and(|run| !run.log.borrow().ended()));
        yielding
    }
}

/// The issuer, whom it names, and the hash of the access secret that was shown, or
/// else of the sign-in key.
type Name = (&'static str, Arc<str>, [u8; 32]);

/// Of everybody who has something here now.
#[derive(Default)]
pub struct Allowances(Mutex<HashMap<Name, Weak<Allowance>>>);

impl Allowances {
    pub fn of(&self, issuer: &'static str, subject: Arc<str>, shown: [u8; 32]) -> Arc<Allowance> {
        let mut allowances = self.0.lock().expect("the lock is never poisoned");
        let name = (issuer, subject, shown);
        if let Some(allowance) = allowances.get(&name).and_then(Weak::upgrade) {
            return allowance;
        }
        allowances.retain(|_, allowance| allowance.strong_count() > 0);
        let allowance = Arc::<Allowance>::default();
        allowances.insert(name, Arc::downgrade(&allowance));
        allowance
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn a_vault_is_limited_and_no_other_with_it() {
        let allowances = Allowances::default();
        let of =
            |issuer, subject: &str, shown: u8| allowances.of(issuer, subject.into(), [shown; 32]);
        let thief = of("redpill", "alice", 1);
        let mut turns = Vec::new();
        for _ in 0..TURNS {
            turns.push(thief.turn().await.unwrap());
        }
        let runs: Vec<_> = (0..RUNS).map(|_| thief.run().unwrap()).collect();
        let room = thief.run_bytes.take(RUN_BYTES).unwrap();
        // Another request with the same secret finds the same limits.
        let again = of("redpill", "alice", 1);
        assert_eq!(again.turn().await.err().unwrap().kind, ErrorKind::RateLimit);
        assert_eq!(again.run().unwrap_err().kind, ErrorKind::Busy);
        assert!(again.run_bytes.take(1).is_none());
        for other in [
            of("redpill", "alice", 2),
            of("redpill", "bob", 1),
            of("phala", "alice", 1),
        ] {
            assert!(other.turn().await.is_ok() && other.run().is_ok());
            assert!(other.run_bytes.take(RUN_BYTES).is_some());
        }
        turns.pop();
        assert!(again.turn().await.is_ok());
        drop((runs, room));
        assert!(again.run().is_ok() && again.run_bytes.take(RUN_BYTES).is_some());
    }

    #[test]
    fn whoever_holds_most_is_refused_first() {
        let shared = Budget::new(400 * MIB);
        let own: Vec<_> = (0..10).map(|_| Budget::new(100 * MIB)).collect();
        let take = |own: &Budget| Rooms::take(own, &shared, 5 * MIB);
        // All take what they can.
        let mut held: Vec<_> = (0..20)
            .flat_map(|_| {
                own.iter()
                    .filter_map(|own| take(own).ok())
                    .collect::<Vec<_>>()
            })
            .collect();
        assert!(
            own.iter()
                .all(|own| take(own).err() == Some(Full::Instance))
        );
        let late = Budget::new(100 * MIB);
        held.push(take(&late).unwrap());
        // One alone may take all that is its own.
        drop(held);
        let alone: Vec<_> = (0..20).map(|_| take(&late).unwrap()).collect();
        assert_eq!(take(&late).err(), Some(Full::Own));
        assert_eq!(alone.len(), 20);
    }
}
