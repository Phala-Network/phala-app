//! The runs this instance holds in memory, and how much that may be.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, Weak};

use tokio::sync::{OwnedSemaphorePermit, Semaphore, watch};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::access::Owner;
use crate::allowances::{Allowance, Budget, Full, Rooms};
use crate::error::{Error, ErrorKind, Result};
use crate::reply::ReplyLog;

/// What runs and their followers may hold on this instance.
const INSTANCE_BYTES: usize = 2 * 1024 * 1024 * 1024;
/// What one allowance keeps for finished runs. The oldest go first.
const FINISHED_BYTES: usize = 16 * 1024 * 1024;
const FOLLOWERS: usize = 16;

pub type RunKey = (Uuid, Uuid);

/// A run this instance holds, until some time after its end.
pub struct ActiveRun {
    /// Who started it. The database says where a run belongs, and may be made to
    /// say anything, so nobody else gets to see or stop it.
    owner: Owner,
    pub allowance: Arc<Allowance>,
    pub log: watch::Sender<ReplyLog>,
    /// Asks the run to end.
    pub stop: CancellationToken,
    room: Mutex<Rooms>,
    followers: Arc<Semaphore>,
}

/// Held by whoever follows a run.
pub struct Follower {
    _place: OwnedSemaphorePermit,
    _room: Rooms,
}

impl ActiveRun {
    pub fn new(owner: Owner, allowance: Arc<Allowance>, log: ReplyLog, room: Rooms) -> Self {
        Self {
            owner,
            allowance,
            log: watch::Sender::new(log),
            stop: CancellationToken::new(),
            room: Mutex::new(room),
            followers: Arc::new(Semaphore::new(FOLLOWERS)),
        }
    }

    /// The issuer and the user id of who started it.
    pub fn person(&self) -> (&'static str, &str) {
        self.owner.person()
    }

    /// Gives back what the run does not hold any more.
    pub fn shrink(&self, bytes: usize) {
        let mut room = self.room.lock().expect("the room lock is never poisoned");
        room.shrink(bytes);
    }
}

/// What the registry itself knows of a run, so that it never asks the log.
struct Held {
    allowance: Arc<Allowance>,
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
    memory: Budget,
}

impl Default for Registry {
    fn default() -> Self {
        Self::with_memory(INSTANCE_BYTES)
    }
}

impl Registry {
    pub fn with_memory(bytes: usize) -> Self {
        Self {
            runs: Mutex::default(),
            memory: Budget::new(bytes),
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
            allowance: run.allowance.clone(),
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

    /// Takes memory for a run or a follower. Finished runs give way, the oldest
    /// first.
    pub fn room(&self, allowance: &Allowance, bytes: usize) -> Result<Rooms> {
        loop {
            let full = match Rooms::take(&allowance.run_bytes, &self.memory, bytes) {
                Ok(rooms) => return Ok(rooms),
                Err(Full::Own) => return Err(Full::Own.into()),
                Err(full) => full,
            };
            let mut runs = self.runs();
            let oldest = runs
                .values_mut()
                .filter(|held| held.kept.is_some() && held.finished.is_some())
                .min_by_key(|held| held.finished);
            oldest.ok_or(full)?.kept = None;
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
        let room = self.room(&run.allowance, weight)?;
        Ok(Follower {
            _place: place,
            _room: room,
        })
    }

    /// The run is over. Its log stays for a while, if its allowance has room.
    pub fn finish(&self, key: RunKey, run: &ActiveRun) {
        let weight = run.log.borrow().weight();
        run.shrink(weight);
        let mut runs = self.runs();
        if let Some(held) = runs.get_mut(&key) {
            held.finished = Some((Instant::now(), weight));
        }
        let mut finished: Vec<_> = runs
            .iter_mut()
            .filter(|(_, held)| Arc::ptr_eq(&held.allowance, &run.allowance) && held.kept.is_some())
            .filter_map(|(_, held)| Some((held.finished?, held)))
            .collect();
        finished.sort_unstable_by_key(|(finished, _)| *finished);
        let mut bytes = 0;
        for ((_, weight), held) in finished.into_iter().rev() {
            bytes += weight;
            if bytes > FINISHED_BYTES {
                held.kept = None;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIB: usize = 1024 * 1024;

    fn hold(
        registry: &Registry,
        allowance: &Arc<Allowance>,
        text: usize,
    ) -> Result<(RunKey, Arc<ActiveRun>)> {
        let mut log = ReplyLog::new(Uuid::nil(), 0, "model".into(), None);
        log.continue_parts(vec![
            serde_json::json!({ "type": "text", "text": "x".repeat(text) }),
        ]);
        let key = (Uuid::new_v4(), Uuid::new_v4());
        let run = Arc::new(ActiveRun::new(
            Owner::alice(),
            allowance.clone(),
            log,
            registry.room(allowance, text + MIB)?,
        ));
        registry.insert(key, run.clone());
        Ok((key, run))
    }

    #[test]
    fn finished_runs_give_way_and_running_ones_do_not() {
        let registry = Registry::with_memory(12 * MIB);
        let hold = || hold(&registry, &Arc::default(), MIB);
        let (first, run) = hold().unwrap();
        registry.finish(first, &run);
        drop(run);
        let mut running = Vec::new();
        while registry.get(first).is_some() {
            running.push(hold().unwrap().0);
        }
        assert_eq!(running.len(), 5, "then the finished run gave way");
        assert_eq!(hold().err().unwrap().kind, ErrorKind::Service);
        assert!(running.iter().all(|key| registry.get(*key).is_some()));
        // What ends gives its memory back.
        registry.remove(running[0]);
        assert!(hold().is_ok());
    }

    #[test]
    fn a_vault_keeps_its_newest_finished_runs() {
        let registry = Registry::default();
        let (allowance, other) = (Arc::<Allowance>::default(), Arc::<Allowance>::default());
        let mut keys = Vec::new();
        for allowance in [&other].into_iter().chain([&allowance; 20]) {
            let (key, run) = hold(&registry, allowance, MIB).unwrap();
            registry.finish(key, &run);
            keys.push(key);
        }
        let kept: Vec<_> = keys
            .iter()
            .map(|key| registry.get(*key).is_some())
            .collect();
        assert!(kept[0], "another vault's");
        let count = kept[1..].iter().filter(|kept| **kept).count();
        assert!((10..=16).contains(&count), "{count}");
        assert!(!kept[1] && kept[20]);
    }

    #[test]
    fn one_vault_cannot_fill_the_instance() {
        let registry = Registry::with_memory(INSTANCE_BYTES);
        let (thief, other) = (Allowance::default(), Allowance::default());
        let mut taken = Vec::new();
        let refused = loop {
            match registry.room(&thief, 64 * MIB) {
                Ok(room) => taken.push(room),
                Err(error) => break error,
            }
        };
        assert_eq!(refused.kind, ErrorKind::RateLimit);
        assert_eq!(taken.len(), 8);
        assert!(registry.room(&other, 512 * MIB).is_ok());
    }

    #[test]
    fn a_run_has_a_limited_number_of_followers() {
        let registry = Registry::default();
        let (_, run) = hold(&registry, &Arc::default(), 1).unwrap();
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
        let waited = finished.recv_timeout(std::time::Duration::from_secs(30));
        assert!(waited.is_ok(), "{what} waits for a lock");
    }

    #[test]
    fn the_registry_and_a_log_never_wait_for_each_other() {
        let registry = Arc::new(Registry::with_memory(8 * MIB));
        let allowance = Arc::<Allowance>::default();
        let (_, written) = hold(&registry, &allowance, MIB).unwrap();
        let (other, run) = hold(&registry, &allowance, MIB).unwrap();
        // Memory is as good as full, so who asks to follow needs the registry. While that is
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
