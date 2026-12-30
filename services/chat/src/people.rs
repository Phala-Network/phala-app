//! What one person may take of what everybody shares on this instance. Without
//! that, whoever has one sign-in could keep all others from being served. Requests
//! that show only a sign-in key are counted apart, so that somebody who stole one
//! keeps not even its owner from an unlocked vault.

use std::collections::HashMap;
use std::sync::{Arc, Weak};
use std::time::Duration;

use tokio::sync::{Mutex, OwnedSemaphorePermit, Semaphore};
use tokio::time::timeout;

use crate::error::{Error, ErrorKind, Result};

const MIB: usize = 1024 * 1024;
/// Memory is counted in these units.
const UNIT: usize = 1024;
/// Requests at work. Each has one connection to the database at most.
const TURNS: usize = 3;
const TURN_WAIT: Duration = Duration::from_secs(10);
/// Those active now, in all vaults of a person.
const RUNS: usize = 4;
/// For runs and those who follow them, and for answers on their way.
const RUN_BYTES: usize = 512 * MIB;
const ANSWER_BYTES: usize = 128 * MIB;

fn units(bytes: usize) -> usize {
    bytes.div_ceil(UNIT)
}

/// Memory that everybody shares.
pub struct Budget(Arc<Semaphore>);

impl Budget {
    pub fn new(bytes: usize) -> Self {
        Self(Arc::new(Semaphore::new(units(bytes))))
    }

    /// Nothing if there is not as much left.
    pub fn take(&self, bytes: usize) -> Option<Room> {
        let units = u32::try_from(units(bytes)).ok()?;
        self.0.clone().try_acquire_many_owned(units).ok().map(Room)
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

/// A person's own part of each budget. Whatever is taken of it goes together with
/// the person, who would else be counted anew.
pub struct Person {
    turns: Arc<Semaphore>,
    runs: Arc<Semaphore>,
    /// Replies are saved one at a time. They wait here for a vault somebody keeps
    /// locked, and not with a connection each.
    pub saving: Mutex<()>,
    pub run_bytes: Budget,
    pub answer_bytes: Budget,
}

impl Default for Person {
    fn default() -> Self {
        Self {
            turns: Arc::new(Semaphore::new(TURNS)),
            runs: Arc::new(Semaphore::new(RUNS)),
            saving: Mutex::default(),
            run_bytes: Budget::new(RUN_BYTES),
            answer_bytes: Budget::new(ANSWER_BYTES),
        }
    }
}

/// Held by a request while it is at work.
pub struct Turn {
    _place: OwnedSemaphorePermit,
    _person: Arc<Person>,
}

impl Person {
    /// Waits until fewer of this person's requests are at work.
    pub async fn turn(self: &Arc<Self>) -> Result<Turn> {
        match timeout(TURN_WAIT, self.turns.clone().acquire_owned()).await {
            Ok(Ok(place)) => Ok(Turn {
                _place: place,
                _person: self.clone(),
            }),
            _ => Err(Error::from(ErrorKind::RateLimit).retry_after(5)),
        }
    }

    /// A place for one more run, in whichever vault.
    pub fn run(&self) -> Result<OwnedSemaphorePermit> {
        let place = self.runs.clone().try_acquire_owned();
        place.map_err(|_| ErrorKind::Busy.into())
    }
}

/// The issuer, whom it names, and whether a vault's access secret was shown.
type Name = (&'static str, Arc<str>, bool);

/// Everybody who has something here now.
#[derive(Default)]
pub struct People(std::sync::Mutex<HashMap<Name, Weak<Person>>>);

impl People {
    pub fn person(&self, issuer: &'static str, subject: &Arc<str>, unlocked: bool) -> Arc<Person> {
        let mut people = self.0.lock().expect("the lock is never poisoned");
        let key = (issuer, subject.clone(), unlocked);
        if let Some(person) = people.get(&key).and_then(Weak::upgrade) {
            return person;
        }
        people.retain(|_, person| person.strong_count() > 0);
        let person = Arc::<Person>::default();
        people.insert(key, Arc::downgrade(&person));
        person
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn a_person_is_limited_and_nobody_else_with_them() {
        let people = People::default();
        let (alice, bob) = (Arc::from("alice"), Arc::from("bob"));
        let thief = people.person("redpill", &alice, true);
        let mut turns = Vec::new();
        for _ in 0..TURNS {
            turns.push(thief.turn().await.unwrap());
        }
        let runs: Vec<_> = (0..RUNS).map(|_| thief.run().unwrap()).collect();
        let room = thief.run_bytes.take(RUN_BYTES).unwrap();
        // Another request of the same person finds the same limits.
        let again = people.person("redpill", &alice, true);
        assert_eq!(again.turn().await.err().unwrap().kind, ErrorKind::RateLimit);
        assert_eq!(again.run().unwrap_err().kind, ErrorKind::Busy);
        assert!(again.run_bytes.take(1).is_none());
        for other in [
            people.person("redpill", &bob, true),
            people.person("phala", &alice, true),
            people.person("redpill", &alice, false),
        ] {
            assert!(other.turn().await.is_ok() && other.run().is_ok());
            assert!(other.run_bytes.take(RUN_BYTES).is_some());
        }
        turns.pop();
        assert!(again.turn().await.is_ok());
        drop((runs, room));
        assert!(again.run().is_ok() && again.run_bytes.take(RUN_BYTES).is_some());
    }
}
