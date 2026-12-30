//! The work of a run: it calls the model, saves the reply as it grows, and ends.

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::OwnedSemaphorePermit;
use tokio::time::{Instant, MissedTickBehavior, interval_at, sleep, timeout, timeout_at};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::crypto::{ChatKey, RecordPlace};
use crate::error::{ErrorKind, Result};
use crate::gateway::Exchange;
use crate::issuer::Issuer;
use crate::registry::{ActiveRun, RunKey};
use crate::reply::{EndState, Event, ReplyError};
use crate::store::{self, RunKind, RunState, Writer};
use crate::title;
use crate::{App, now_ms};

const TITLE_TIME: Duration = Duration::from_secs(60);
const SAVE_TRIES: u32 = 6;

/// Where a run's reply is stored.
pub struct ReplyStore {
    pub key: ChatKey,
    pub chat: Uuid,
    pub record: Uuid,
    pub kind: RunKind,
    /// The last revision written, and what it counts.
    pub revision: i64,
    pub cost: i64,
}

/// Everything a run needs besides its log.
pub struct Job {
    pub app: App,
    pub issuer: Arc<Issuer>,
    pub credential: Zeroizing<String>,
    pub vault: Uuid,
    pub id: Uuid,
    pub model: String,
    /// The model request, until it is sent.
    pub request: Zeroizing<Vec<u8>>,
    pub title_prompt: Option<Zeroizing<String>>,
    pub store: Option<ReplyStore>,
    pub active: Arc<ActiveRun>,
    /// Counts it among the runs of its person.
    pub place: OwnedSemaphorePermit,
}

/// Carries a run out, and settles it however the work ends.
pub async fn supervise(
    app: App,
    key: RunKey,
    active: Arc<ActiveRun>,
    work: impl Future<Output = ()> + Send + 'static,
) {
    // A task of its own, so that a panic ends here.
    let _ = tokio::spawn(work).await;
    if !active.log.borrow().ended() {
        tracing::error!("a run broke off");
        for attempt in 0..SAVE_TRIES {
            sleep(Duration::from_millis(500) * attempt * attempt).await;
            match interrupt(&app, key).await {
                Err(error) if error.kind == ErrorKind::Service => {}
                _ => break,
            }
        }
        let event = end_event(EndState::Interrupted, None, None);
        active.log.send_modify(|log| log.push(now_ms(), event));
    }
    app.registry.finish(key, &active);
    drop(active);
    // Whoever comes back soon can still read it.
    sleep(app.timing.log_kept).await;
    app.registry.release(key);
}

async fn interrupt(app: &App, (vault, id): RunKey) -> Result<()> {
    let mut writer = Writer::begin(&app.database.runs, vault).await?;
    let _ = writer
        .set_run_state(id, RunState::Interrupted, None)
        .await?;
    writer.commit().await
}

impl ReplyStore {
    pub async fn write(&mut self, writer: &mut Writer, vault: Uuid, content: &[u8]) -> Result<()> {
        let place = RecordPlace::new(vault, self.chat, self.record, self.revision + 1);
        let sealed = self.key.seal(place, content);
        writer
            .write_reply(
                (self.chat, self.record, self.kind),
                self.revision,
                &sealed,
                self.cost,
            )
            .await?;
        self.revision += 1;
        self.cost = store::cost(sealed.len());
        Ok(())
    }
}

/// How the model's part of a run ended.
enum Outcome {
    Done(Exchange),
    /// The text reached this service's limit.
    CutOff,
    Stopped,
    Failed(ErrorKind),
}

impl Job {
    /// `held` is what the run holds once its request is sent.
    pub async fn run(mut self, held: usize) {
        let deadline = Instant::now() + self.app.timing.run_limit;
        let outcome = self.generate(deadline, held).await;
        let (state, error) = match outcome {
            Outcome::Done(exchange) => {
                self.finish(&exchange, deadline).await;
                (EndState::Done, None)
            }
            Outcome::CutOff => (EndState::Done, None),
            Outcome::Stopped => (EndState::Stopped, None),
            Outcome::Failed(kind) => (EndState::Failed, Some(ReplyError::from(kind))),
        };
        self.end(state, error).await;
    }

    fn push(&self, event: Event) {
        let at = now_ms();
        self.active.log.send_modify(|log| log.push(at, event));
    }

    /// Adds text of the model as far as it has room. False once there is none.
    fn write(&self, text: String, event: fn(String) -> Event) -> bool {
        let (text, whole) = self.active.log.borrow().fit(text);
        if !text.is_empty() {
            self.push(event(text));
        }
        whole
    }

    /// Whether the run is still this instance's. Asked before every model call.
    async fn renew_lease(&self) -> Result<bool> {
        let (key, lease) = ((self.vault, self.id), self.app.timing.lease);
        let leases = &self.app.database.leases;
        let lost = store::renew_leases(leases, &[key], lease.as_secs_f64()).await?;
        Ok(lost.is_empty())
    }

    async fn generate(&mut self, deadline: Instant, held: usize) -> Outcome {
        // The start may have waited long, or the run was ended since.
        match self.renew_lease().await {
            Ok(true) => {}
            Ok(false) => return Outcome::Stopped,
            Err(error) => return Outcome::Failed(error.kind),
        }
        let active = self.active.clone();
        let issuer = self.issuer.clone();
        let request = std::mem::take(&mut self.request);
        let request = issuer.gateway.reply(&self.credential, request);
        let mut reply = tokio::select! {
            biased;
            () = active.stop.cancelled() => return Outcome::Stopped,
            reply = timeout_at(deadline, request) => match reply {
                Ok(Ok(reply)) => reply,
                Ok(Err(kind)) => return Outcome::Failed(kind),
                Err(_) => return Outcome::Failed(ErrorKind::Timeout),
            },
        };
        // The request is sent and gone.
        active.shrink(held);
        let every = self.app.timing.save_every;
        let mut save = interval_at(Instant::now() + every, every);
        save.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut saved = 0;
        let mut finished = false;
        loop {
            let chunk = tokio::select! {
                biased;
                // The model is done: the rest is the end of the response.
                () = active.stop.cancelled(), if !finished => return Outcome::Stopped,
                _ = save.tick() => {
                    let cursor = active.log.borrow().cursor();
                    if cursor > saved {
                        match self.save().await {
                            Ok(true) => saved = cursor,
                            // Ended elsewhere.
                            Ok(false) => return Outcome::Stopped,
                            // The next save holds this text too.
                            Err(_) => {}
                        }
                    }
                    continue;
                }
                chunk = timeout_at(deadline, reply.next()) => chunk,
            };
            let chunk = match chunk {
                Ok(Ok(Some(chunk))) => chunk,
                Ok(Ok(None)) if finished => return Outcome::Done(reply.close()),
                Ok(Err(kind)) if !finished => return Outcome::Failed(kind),
                Err(_) if !finished => return Outcome::Failed(ErrorKind::Timeout),
                Ok(Ok(None)) => return Outcome::Failed(ErrorKind::Service),
                // The text is complete, but no receipt can match what arrived.
                Ok(Err(_)) | Err(_) => return Outcome::Done(reply.close()),
            };
            if let Some(usage) = chunk.usage {
                active.log.send_modify(|log| log.set_usage(usage));
            }
            if finished {
                continue;
            }
            let fits = chunk
                .reasoning
                .is_none_or(|text| self.write(text, |text| Event::Reasoning { text }))
                && chunk
                    .text
                    .is_none_or(|text| self.write(text, |text| Event::Text { text }));
            if !fits {
                self.push(Event::Finish {
                    truncated: true,
                    reason: None,
                });
                return Outcome::CutOff;
            }
            if let Some(finish) = chunk.finished {
                finished = true;
                self.push(Event::Finish {
                    truncated: finish.truncated,
                    reason: finish.reason,
                });
            }
        }
    }

    /// The receipt and the title. Neither can fail a reply that is complete.
    async fn finish(&mut self, exchange: &Exchange, deadline: Instant) {
        // A crash from here on loses no text.
        let _ = self.save().await;
        let gateway = &self.issuer.gateway;
        let receipt = async {
            if let Some(receipt) = gateway.receipt(&self.credential, exchange).await {
                self.push(Event::Receipt { receipt });
            }
        };
        let title = async {
            let Some(prompt) = &self.title_prompt else {
                return;
            };
            if !matches!(self.renew_lease().await, Ok(true)) {
                return;
            }
            let answer = gateway.answer(&self.credential, &self.model, prompt);
            if let Ok(Ok(answer)) = timeout(TITLE_TIME, answer).await
                && let Some(title) = title::clean(&answer)
            {
                self.push(Event::Title { title });
            }
        };
        let _ = tokio::select! {
            () = self.active.stop.cancelled() => Ok(()),
            both = timeout_at(deadline, async { tokio::join!(receipt, title); }) => both,
        };
    }

    /// Saves the reply so far. False when the run was ended elsewhere.
    async fn save(&mut self) -> Result<bool> {
        let Some(store) = &mut self.store else {
            return Ok(true);
        };
        let _turn = self.active.person.saving.lock().await;
        let content = Zeroizing::new(self.active.log.borrow().record());
        let mut writer = Writer::begin(&self.app.database.runs, self.vault).await?;
        let running = writer
            .set_run_state(self.id, RunState::Running, None)
            .await?;
        if running.is_err() {
            return Ok(false);
        }
        write_and_commit(store, writer, self.vault, &content).await?;
        Ok(true)
    }

    /// Saves the reply and the end of the run together, then tells followers.
    async fn end(mut self, state: EndState, error: Option<ReplyError>) {
        let at = now_ms();
        let content = Zeroizing::new(self.active.log.borrow().final_record(
            at,
            state,
            error.as_ref(),
        ));
        let mut ended = Err(ErrorKind::Service.into());
        for attempt in 0..SAVE_TRIES {
            sleep(Duration::from_millis(500) * attempt * attempt).await;
            ended = self.save_end(state, error.as_ref(), &content).await;
            // Only an unreachable database is worth another try.
            if !matches!(&ended, Err(error) if error.kind == ErrorKind::Service) {
                break;
            }
        }
        // Whoever hears of the end may start the next.
        drop(self.place);
        let event = match ended {
            Ok(Ok(revision)) => Event::End {
                state,
                error,
                revision,
                usage: self.active.log.borrow().usage(),
            },
            // Ended elsewhere: its chat or vault is gone, or its lease ran out.
            Ok(Err(RunState::Interrupted)) => end_event(EndState::Interrupted, None, None),
            Ok(Err(_)) => end_event(EndState::Stopped, None, None),
            Err(error) => {
                tracing::error!(kind = ?error.kind, "a reply could not be saved");
                end_event(EndState::Failed, Some(error.kind.into()), None)
            }
        };
        self.active.log.send_modify(|log| log.push(at, event));
    }

    async fn save_end(
        &mut self,
        state: EndState,
        error: Option<&ReplyError>,
        content: &[u8],
    ) -> Result<Result<Option<i64>, RunState>> {
        let _turn = self.active.person.saving.lock().await;
        let mut writer = match Writer::begin(&self.app.database.runs, self.vault).await {
            Ok(writer) => writer,
            // The vault is gone, and the run with it.
            Err(error) if error.kind == ErrorKind::NotFound => return Ok(Err(RunState::Stopped)),
            Err(error) => return Err(error),
        };
        let error = error.map(|error| error.kind);
        if let Err(state) = writer.set_run_state(self.id, state.into(), error).await? {
            return Ok(Err(state));
        }
        match &mut self.store {
            Some(store) => {
                write_and_commit(store, writer, self.vault, content).await?;
                Ok(Ok(Some(store.revision)))
            }
            None => {
                writer.commit().await?;
                Ok(Ok(None))
            }
        }
    }
}

/// Counts the revision as written only once it is committed.
async fn write_and_commit(
    store: &mut ReplyStore,
    mut writer: Writer,
    vault: Uuid,
    content: &[u8],
) -> Result<()> {
    let before = (store.revision, store.cost);
    let written = match store.write(&mut writer, vault, content).await {
        Ok(()) => writer.commit().await,
        Err(error) => Err(error),
    };
    if written.is_err() {
        (store.revision, store.cost) = before;
    }
    written
}

pub fn end_event(state: EndState, error: Option<ReplyError>, revision: Option<i64>) -> Event {
    Event::End {
        state,
        error,
        revision,
        usage: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Timing;
    use crate::access::Owner;
    use crate::people::Person;
    use crate::reply::ReplyLog;
    use crate::store::NewRun;
    use sqlx::PgPool;

    #[sqlx::test]
    async fn a_run_whose_work_panics_is_over(pool: PgPool) {
        let vault = store::a_vault(&pool).await;
        let timing = Timing {
            log_kept: Duration::ZERO,
            ..Timing::default()
        };
        let app = App::idle(pool.clone(), timing);
        let key = (vault, Uuid::now_v7());
        let mut writer = Writer::begin(&pool, key.0).await.unwrap();
        let run = NewRun {
            id: key.1,
            kind: RunKind::Reply,
            reply: None,
            instance: "here",
            state: RunState::Running,
            lease_seconds: 60.0,
        };
        writer.insert_run(run).await.unwrap();
        writer.commit().await.unwrap();
        let log = ReplyLog::new(key.1, 0, "model".into(), None);
        let person = Arc::<Person>::default();
        let active = Arc::new(ActiveRun::new(
            Owner::alice(),
            person.clone(),
            log,
            app.registry.room(&person, 1).unwrap(),
        ));
        app.registry.insert(key, active.clone());

        supervise(app.clone(), key, active.clone(), async {
            panic!("planned")
        })
        .await;

        let stored = store::find_run(&pool, key.0, key.1).await.unwrap().unwrap();
        assert_eq!(stored.state, RunState::Interrupted);
        assert!(active.log.borrow().ended());
        drop(active);
        assert!(app.registry.get(key).is_none());
    }
}
