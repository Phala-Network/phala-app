//! The runs this instance holds in memory, and how much that may be.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, Weak};

use tokio::sync::{OwnedSemaphorePermit, Semaphore, watch};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::access::Owner;
use crate::error::{Error, ErrorKind, Result};
use crate::reply::ReplyLog;

/// What runs and their followers may hold on this instance.
const INSTANCE_BYTES: usize = 2 * 1024 * 1024 * 1024;
/// What requests may hold while they arrive, before anyone knows from whom. It
/// comes on top.
const UPLOAD_BYTES: usize = INSTANCE_BYTES / 4;
/// What the finished runs of one vault may hold. The oldest go first.
const VAULT_BYTES: usize = 16 * 1024 * 1024;
const FOLLOWERS: usize = 16;
/// Memory is counted in these units.
const UNIT: usize = 1024;

pub type RunKey = (Uuid, Uuid);

/// A share of the instance's memory, given back when dropped.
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

fn units(bytes: usize) -> usize {
    bytes.div_ceil(UNIT)
}

/// A run this instance holds, until some time after its end.
pub struct ActiveRun {
    /// Who started it. The database says where a run belongs, and may be made to
    /// say anything, so nobody else gets to see or stop it.
    owner: Owner,
    pub log: watch::Sender<ReplyLog>,
    /// Asks the run to end.
    pub stop: CancellationToken,
    room: Mutex<Room>,
    followers: Arc<Semaphore>,
}

/// Held by whoever follows a run.
pub struct Follower {
    _place: OwnedSemaphorePermit,
    _room: Room,
}

impl ActiveRun {
    pub fn new(owner: Owner, log: ReplyLog, room: Room) -> Self {
        Self {
            owner,
            log: watch::Sender::new(log),
            stop: CancellationToken::new(),
            room: Mutex::new(room),
            followers: Arc::new(Semaphore::new(FOLLOWERS)),
        }
    }

    /// Gives back what the run does not hold any more.
    pub fn shrink(&self, bytes: usize) {
        let mut room = self.room.lock().expect("the room lock is never poisoned");
        room.shrink(bytes);
    }
}

/// What the registry itself knows of a run, so that it never asks the log.
struct Held {
    /// Whoever follows a run keeps its log alive, so a deletion has to find it
    /// for as long.
    run: Weak<ActiveRun>,
    /// Keeps the log for those who come later, until it gives way.
    kept: Option<Arc<ActiveRun>>,
    /// When the run ended, and what its log holds since then.
    finished: Option<(Instant, usize)>,
}

/// Lock order: the lock of `runs` and that of a log are never held together.
/// A borrow of a log ends before `runs` is locked, and no log is read or
/// written under `runs`. The lock of a run's room is held for `shrink` alone.
pub struct Registry {
    runs: Mutex<HashMap<RunKey, Held>>,
    memory: Arc<Semaphore>,
    uploads: Arc<Semaphore>,
}

impl Default for Registry {
    fn default() -> Self {
        Self::with_memory(INSTANCE_BYTES, UPLOAD_BYTES)
    }
}

impl Registry {
    pub fn with_memory(bytes: usize, uploads: usize) -> Self {
        Self {
            runs: Mutex::default(),
            memory: Arc::new(Semaphore::new(bytes / UNIT)),
            uploads: Arc::new(Semaphore::new(uploads / UNIT)),
        }
    }

    fn runs(&self) -> MutexGuard<'_, HashMap<RunKey, Held>> {
        self.runs
            .lock()
            .expect("the registry lock is never poisoned")
    }

    pub fn get(&self, key: RunKey) -> Option<Arc<ActiveRun>> {
        self.runs().get(&key)?.run.upgrade()
    }

    /// The run, for a request that wants to read or stop it.
    pub fn get_as(&self, owner: &Owner, key: RunKey) -> Result<Option<Arc<ActiveRun>>> {
        match self.get(key) {
            Some(run) if !run.owner.is(owner) => Err(ErrorKind::NotFound.into()),
            run => Ok(run),
        }
    }

    pub fn insert(&self, key: RunKey, run: Arc<ActiveRun>) {
        let held = Held {
            run: Arc::downgrade(&run),
            kept: Some(run),
            finished: None,
        };
        let mut runs = self.runs();
        runs.retain(|_, held| held.run.strong_count() > 0);
        runs.insert(key, held);
    }

    /// Nobody can find the run from here on.
    pub fn remove(&self, key: RunKey) -> Option<Arc<ActiveRun>> {
        self.runs().remove(&key)?.run.upgrade()
    }

    /// Keeps the run no longer than its followers do.
    pub fn release(&self, key: RunKey) {
        if let Some(held) = self.runs().get_mut(&key) {
            held.kept = None;
        }
    }

    pub fn held(&self) -> Vec<RunKey> {
        self.runs().keys().copied().collect()
    }

    pub fn held_by(&self, vault: Uuid) -> Vec<RunKey> {
        let runs = self.runs();
        runs.keys().filter(|key| key.0 == vault).copied().collect()
    }

    pub fn unfinished(&self) -> Vec<RunKey> {
        let runs = self.runs();
        let open = runs.iter().filter(|(_, held)| held.finished.is_none());
        open.map(|(key, _)| *key).collect()
    }

    /// Takes a share of what is there for requests that arrive.
    pub fn upload(&self, bytes: usize) -> Result<Room> {
        let wanted = u32::try_from(units(bytes)).ok();
        let permit =
            wanted.and_then(|wanted| self.uploads.clone().try_acquire_many_owned(wanted).ok());
        permit
            .map(Room)
            .ok_or_else(|| Error::from(ErrorKind::Service).retry_after(5))
    }

    /// Takes a share of the memory. Finished runs give way, the oldest first.
    pub fn room(&self, bytes: usize) -> Result<Room> {
        let full = || Error::from(ErrorKind::Service).retry_after(5);
        let wanted = u32::try_from(units(bytes)).map_err(|_| full())?;
        loop {
            if let Ok(permit) = self.memory.clone().try_acquire_many_owned(wanted) {
                return Ok(Room(permit));
            }
            let mut runs = self.runs();
            let oldest = runs
                .values_mut()
                .filter(|held| held.kept.is_some() && held.finished.is_some())
                .min_by_key(|held| held.finished);
            oldest.ok_or_else(full)?.kept = None;
        }
    }

    pub fn follow(&self, run: &ActiveRun) -> Result<Follower> {
        let place = run
            .followers
            .clone()
            .try_acquire_owned()
            .map_err(|_| Error::from(ErrorKind::RateLimit).retry_after(5))?;
        // It is sent a copy of the reply so far.
        let weight = run.log.borrow().weight();
        let room = self.room(weight)?;
        Ok(Follower {
            _place: place,
            _room: room,
        })
    }

    /// The run is over. Its log stays for a while, if the vault has room.
    pub fn finish(&self, key: RunKey, run: &ActiveRun) {
        let weight = run.log.borrow().weight();
        run.shrink(weight);
        let mut runs = self.runs();
        if let Some(held) = runs.get_mut(&key) {
            held.finished = Some((Instant::now(), weight));
        }
        let mut finished: Vec<_> = runs
            .iter_mut()
            .filter(|(other, held)| other.0 == key.0 && held.kept.is_some())
            .filter_map(|(_, held)| Some((held.finished?, held)))
            .collect();
        finished.sort_unstable_by_key(|(finished, _)| *finished);
        let mut bytes = 0;
        for ((_, weight), held) in finished.into_iter().rev() {
            bytes += weight;
            if bytes > VAULT_BYTES {
                held.kept = None;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIB: usize = 1024 * 1024;

    fn hold(registry: &Registry, vault: Uuid, text: usize) -> Result<(RunKey, Arc<ActiveRun>)> {
        let mut log = ReplyLog::new(Uuid::nil(), 0, "model".into(), None);
        log.continue_parts(vec![
            serde_json::json!({ "type": "text", "text": "x".repeat(text) }),
        ]);
        let key = (vault, Uuid::new_v4());
        let run = Arc::new(ActiveRun::new(
            Owner::alice(),
            log,
            registry.room(text + MIB)?,
        ));
        registry.insert(key, run.clone());
        Ok((key, run))
    }

    #[test]
    fn finished_runs_give_way_and_running_ones_do_not() {
        let registry = Registry::with_memory(8 * MIB, 0);
        let vault = Uuid::new_v4();
        let (first, run) = hold(&registry, vault, MIB).unwrap();
        registry.finish(first, &run);
        drop(run);
        let running: Vec<_> = (0..3)
            .map(|_| hold(&registry, vault, MIB).unwrap().0)
            .collect();
        assert!(registry.get(first).is_some());
        let (last, _) = hold(&registry, vault, MIB).unwrap();
        assert!(registry.get(first).is_none(), "the finished run gave way");
        let refused = hold(&registry, vault, MIB).err().unwrap();
        assert_eq!(refused.kind, ErrorKind::Service);
        assert!(running.iter().all(|key| registry.get(*key).is_some()));
        // What ends gives its memory back.
        registry.remove(last);
        assert!(hold(&registry, vault, MIB).is_ok());
    }

    #[test]
    fn a_vault_keeps_its_newest_finished_runs() {
        let registry = Registry::default();
        let (vault, other) = (Uuid::new_v4(), Uuid::new_v4());
        let mut keys = Vec::new();
        for vault in [other].into_iter().chain([vault; 20]) {
            let (key, run) = hold(&registry, vault, MIB).unwrap();
            registry.finish(key, &run);
            keys.push(key);
        }
        let kept = registry.held_by(vault).len();
        assert!((10..=16).contains(&kept), "{kept}");
        assert!(registry.get(keys[1]).is_none() && registry.get(keys[20]).is_some());
        assert_eq!(registry.held_by(other).len(), 1);
    }

    #[test]
    fn a_run_has_a_limited_number_of_followers() {
        let registry = Registry::default();
        let (_, run) = hold(&registry, Uuid::new_v4(), 1).unwrap();
        let mut followers: Vec<_> = (0..FOLLOWERS)
            .map(|_| registry.follow(&run).unwrap())
            .collect();
        let refused = registry.follow(&run).err().unwrap();
        assert_eq!(refused.kind, ErrorKind::RateLimit);
        followers.pop();
        assert!(registry.follow(&run).is_ok());
    }

    /// Does this on a thread of its own, and fails if it waits for a lock.
    fn passes(what: &str, work: impl FnOnce() + Send + 'static) {
        let (done, finished) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            work();
            let _ = done.send(());
        });
        let waited = finished.recv_timeout(std::time::Duration::from_secs(5));
        assert!(waited.is_ok(), "{what} waits for a lock");
    }

    #[test]
    fn the_registry_and_a_log_never_wait_for_each_other() {
        let registry = Arc::new(Registry::with_memory(4 * MIB, 0));
        let vault = Uuid::new_v4();
        let (_, written) = hold(&registry, vault, MIB).unwrap();
        let (other, run) = hold(&registry, vault, MIB).unwrap();
        // Memory is full, so who asks to follow needs the registry. While that is
        // busy, the log is written.
        let runs = registry.runs();
        let (follower, followed) = (registry.clone(), written.clone());
        let following = std::thread::spawn(move || follower.follow(&followed).map(drop));
        std::thread::sleep(std::time::Duration::from_millis(200));
        let log = written.clone();
        passes("a log", move || log.log.send_modify(|_| {}));
        drop(runs);
        assert!(following.join().unwrap().is_err());
        // While a log is written, the registry works.
        written.log.send_modify(|_| {
            let registry = registry.clone();
            passes("the registry", move || {
                registry.unfinished();
                registry.finish(other, &run);
            });
        });
    }
}
