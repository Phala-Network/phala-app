//! The work of a run: it calls the model, saves the reply as it grows, and ends.

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tokio::sync::OwnedSemaphorePermit;
use tokio::time::{Instant, MissedTickBehavior, interval_at, sleep, timeout, timeout_at};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::crypto::{ChatKey, OVERHEAD, RecordPlace};
use crate::error::{ErrorKind, Result};
use crate::gateway::{Exchange, ReplyRequest};
use crate::page::{Links, Passage, Plain};
use crate::push;
use crate::registry::{ActiveRun, RunKey};
use crate::reply::{EndState, Event, Found, ReplyError, SearchError};
use crate::request::Limit;
use crate::research::Research;
use crate::search::{self, Page};
use crate::store::{self, RunKind, RunState, Writer};
use crate::title;
use crate::tools::{Lookup, Tool, Tools, Wish};
use crate::workspace::{COMPUTER_BYTES, Workspace};
use crate::{App, now_ms};

const RUN_TIME: Duration = Duration::from_secs(30 * 60);
const TITLE_TIME: Duration = Duration::from_secs(60);
const SAVE_TRIES: u32 = 6;
/// Of a call whose text is not for the user.
const QUIET_LENGTH: usize = 64 * 1024;

/// Where a run's reply is stored.
pub struct ReplyStore {
    pub key: ChatKey,
    pub chat: Uuid,
    pub record: Uuid,
    pub kind: RunKind,
    /// The last revision written, and what it counts.
    pub revision: i64,
    pub cost: i64,
    /// The number of the last write among the changes of the vault.
    pub seq: i64,
    /// How the last write began, if nobody said whether it was committed.
    pub unsure: Option<Vec<u8>>,
}

/// Everything a run needs besides its log.
pub struct Job {
    pub app: App,
    pub credential: Zeroizing<String>,
    pub vault: Uuid,
    pub id: Uuid,
    pub model: String,
    pub request: ReplyRequest,
    pub title_prompt: Option<Zeroizing<String>>,
    /// What the model may do besides writing.
    pub tools: Option<Tools>,
    /// What the user linked. Empty if none of it may be read.
    pub links: Links,
    /// The plan that the run works through, and what is known of it.
    pub research: Option<Research>,
    /// What a call says that is not for the user, while there is one.
    pub quiet: Option<String>,
    /// Only with `Tool::Computer`.
    pub workspace: Option<Workspace>,
    /// Ends the run earlier than the service would.
    pub limit: Option<Limit>,
    pub store: Option<ReplyStore>,
    pub active: Arc<ActiveRun>,
    /// Counts it among the runs of its vault.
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
    /// Returns how the sealed content begins, which no other write shares.
    pub async fn write(
        &mut self,
        writer: &mut Writer,
        vault: Uuid,
        content: &[u8],
    ) -> Result<Vec<u8>> {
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
        Ok(sealed[..OVERHEAD].to_vec())
    }

    /// Finds out whether a write was committed whose answer was lost. The vault's
    /// lock is held, so it is not under way any more.
    async fn find_lost(&mut self, writer: &mut Writer) -> Result<bool> {
        let Some(begins) = &self.unsure else {
            return Ok(false);
        };
        let place = (self.chat, self.record, self.revision + 1);
        let found = writer.reply_that_begins(place, begins).await?;
        self.unsure = None;
        if let Some(cost) = found {
            self.revision += 1;
            self.cost = cost;
        }
        Ok(found.is_some())
    }
}

/// How the model's part of a run ended.
pub enum Outcome {
    Done(Exchange),
    /// The text reached this service's limit.
    CutOff,
    Stopped,
    Failed(ErrorKind),
}

impl Job {
    /// `held` is what the run holds once its request is sent.
    pub async fn run(mut self, held: usize) {
        let time = self
            .limit
            .map_or(RUN_TIME, |limit| Duration::from_secs(limit.seconds));
        let deadline = Instant::now() + time;
        let mut workspace = self.workspace.take();
        let outcome = self.generate(&mut workspace, deadline, held).await;
        let (state, error) = match outcome {
            Outcome::Done(exchange) => {
                self.finish(&exchange, deadline).await;
                (EndState::Done, None)
            }
            Outcome::CutOff => (EndState::Done, None),
            Outcome::Stopped => (EndState::Stopped, None),
            Outcome::Failed(kind) => (EndState::Failed, Some(ReplyError::from(kind))),
        };
        if let Some(workspace) = workspace {
            self.save_files(workspace).await;
        }
        self.end(state, error).await;
    }

    pub fn push(&self, event: Event) {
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

    /// The same for text whose marks are taken out. A passage without room is left out.
    fn write_plain(&self, Plain { text, passages }: Plain) -> bool {
        let whole = self.write(text, |text| Event::Text { text });
        for Passage { n, start, text } in passages {
            let (text, whole) = self.active.log.borrow().fit(text);
            if whole {
                self.push(Event::Passage { n, start, text });
            }
        }
        whole
    }

    /// Whether the run is still this instance's. Asked before every model call.
    pub async fn renew_lease(&self) -> Result<bool> {
        let (key, lease) = ((self.vault, self.id), self.app.timing.lease);
        let leases = &self.app.database.leases;
        let lost = store::renew_leases(leases, &[key], lease.as_secs_f64()).await?;
        Ok(lost.is_empty())
    }

    /// Calls the model, and again after each step it asked for.
    async fn generate(
        &mut self,
        workspace: &mut Option<Workspace>,
        deadline: Instant,
        mut held: usize,
    ) -> Outcome {
        let mut added = Vec::new();
        // Only the runs of a stored chat share one.
        let cache_key = match &self.store {
            Some(store) => store.key.cache_key(),
            None => Uuid::new_v4().to_string(),
        };
        if let Some(research) = self.research.take() {
            return self.research(research, &cache_key, deadline, held).await;
        }
        let mut folder_steps = 0;
        for steps in 0.. {
            // The start or a step may have taken long, or the run was ended since.
            match self.renew_lease().await {
                Ok(true) => {}
                Ok(false) => return Outcome::Stopped,
                Err(error) => return Outcome::Failed(error.kind),
            }
            let has_room = |job: &Self| job.active.log.borrow().has_step_room();
            let gone = workspace.as_ref().is_some_and(|workspace| workspace.gone);
            let tools = self
                .tools
                .filter(|_| !gone && has_room(self))
                .and_then(|tools| tools.remaining(steps - folder_steps, folder_steps));
            let mut offer = tools.map_or_else(Vec::new, |tools| tools.offer(&self.links));
            if tools.is_some_and(|tools| {
                tools
                    .all()
                    .any(|tool| matches!(tool, Tool::Folder | Tool::Document))
            }) && let Some(folder) = &self.active.folder
            {
                offer.extend(folder.tools(self.active.log.borrow().parts()));
            }
            let body = self.request.body(&added, offer, &cache_key);
            if tools.is_none() {
                // It is not sent again.
                self.request = ReplyRequest::default();
                added.clear();
            }
            let (exchange, wish) = match self.call(body, deadline, tools, held).await {
                Ok(ended) => ended,
                Err(outcome) => return outcome,
            };
            let (Some(tools), Some(wish)) = (tools, wish) else {
                return Outcome::Done(exchange);
            };
            let tool = tools.named(&wish.name);
            // An exhausted folder search must never become a web search.
            if self.active.folder.is_some()
                && ((wish.name.starts_with("folder_") && tool != Tool::Folder)
                    || (wish.name.starts_with("document_") && tool != Tool::Document))
            {
                return self.cut_off();
            }
            if !has_room(self) {
                return self.cut_off();
            }
            // Only the remote computer and web exclude each other.
            let folder = tools
                .all()
                .find(|tool| matches!(tool, Tool::Folder | Tool::Document));
            self.tools = match tool {
                Tool::Folder | Tool::Document => Some(tools),
                Tool::Computer { .. } if folder == Some(Tool::Document) => {
                    Some(Tools::with_document(Some(tool.into())))
                }
                _ => Some(tool.into()),
            };
            let step = match (tool, &mut *workspace) {
                (Tool::Folder | Tool::Document, _) => {
                    folder_steps += 1;
                    self.folder_step(wish, &exchange, deadline).await
                }
                (Tool::Computer { .. }, Some(workspace)) => {
                    if !workspace.has_room {
                        let allowance = &self.active.allowance;
                        if let Ok(room) = self.app.registry.room(allowance, COMPUTER_BYTES) {
                            self.active.grow(room);
                            held += COMPUTER_BYTES;
                            workspace.has_room = true;
                        }
                    }
                    self.work(workspace, wish, &exchange, deadline).await
                }
                (Tool::Web(web), _) => {
                    let (lookup, left) = web.take(&wish.name);
                    self.tools = Tools::new(left.available(), folder);
                    match lookup {
                        Lookup::Search => self.search(wish, &exchange, deadline).await,
                        Lookup::Page => {
                            let step = self.read_page(wish, &exchange, deadline, left).await;
                            if self.links.was_idle() {
                                self.tools = Tools::new(Some(web), folder);
                            }
                            step
                        }
                    }
                }
                (Tool::Computer { .. }, None) => return Outcome::Failed(ErrorKind::Service),
            };
            match step {
                Ok(messages) => added.extend(messages),
                Err(outcome) => return outcome,
            }
        }
        unreachable!("the last call has no tools")
    }

    fn cut_off(&self) -> Outcome {
        self.push(Event::Finish {
            truncated: true,
            reason: None,
        });
        Outcome::CutOff
    }

    /// One call of the model. Returns its wish, if it ended with one.
    pub async fn call(
        &mut self,
        body: Zeroizing<Vec<u8>>,
        deadline: Instant,
        tools: Option<Tools>,
        held: usize,
    ) -> Result<(Exchange, Option<Wish>), Outcome> {
        let active = self.active.clone();
        let app = self.app.clone();
        let request = app.gateway.reply(&self.credential, &self.model, body);
        let mut reply = tokio::select! {
            biased;
            () = active.stop.cancelled() => return Err(Outcome::Stopped),
            reply = timeout_at(deadline, request) => match reply {
                Ok(Ok(reply)) => reply,
                Ok(Err(kind)) => return Err(Outcome::Failed(kind)),
                Err(_) => return Err(Outcome::Failed(ErrorKind::Timeout)),
            },
        };
        if tools.is_none() {
            // The request is sent and gone.
            active.shrink(held);
        }
        let every = self.app.timing.save_every;
        let mut save = interval_at(Instant::now() + every, every);
        save.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut saved = 0;
        let mut finished = false;
        let mut said = Wish::default();
        let mut wishes = false;
        let mut left = self.limit.map_or(usize::MAX, |limit| limit.bytes);
        loop {
            let chunk = tokio::select! {
                biased;
                // The model is done: the rest is the end of the response.
                () = active.stop.cancelled(), if !finished => return Err(Outcome::Stopped),
                _ = save.tick() => {
                    let cursor = active.log.borrow().cursor();
                    if cursor > saved {
                        match self.save().await {
                            Ok(true) => saved = cursor,
                            // Ended elsewhere.
                            Ok(false) => return Err(Outcome::Stopped),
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
                Ok(Err(kind)) if !finished => return Err(Outcome::Failed(kind)),
                Err(_) if !finished => return Err(Outcome::Failed(ErrorKind::Timeout)),
                Ok(Ok(None)) if !finished => return Err(Outcome::Failed(ErrorKind::Service)),
                // If it broke off here, the text is complete, but no receipt can
                // match what arrived.
                _ => return Ok((reply.close(), wishes.then_some(said))),
            };
            if let Some(usage) = chunk.usage {
                active.log.send_modify(|log| log.set_usage(usage));
            }
            if finished {
                continue;
            }
            let mut writing = false;
            if let Some(tools) = tools {
                said.reasoning += chunk.reasoning.as_deref().unwrap_or_default();
                said.text += chunk.text.as_deref().unwrap_or_default();
                if let Some(call) = chunk.call {
                    wishes = true;
                    said.add(tools, &call);
                    writing = !call.name.is_empty()
                        && tools.named(&said.name) == Tool::Document
                        && active
                            .folder
                            .as_ref()
                            .is_some_and(|folder| folder.writes_document(&said.name));
                }
            }
            if let Some(quiet) = &mut self.quiet {
                // Far more than any use needs.
                if let Some(text) = chunk.text
                    && quiet.len() + text.len() <= QUIET_LENGTH
                {
                    *quiet += &text;
                }
                finished |= chunk.finished.is_some();
                continue;
            }
            let length =
                [&chunk.reasoning, &chunk.text].map(|text| text.as_ref().map_or(0, String::len));
            let Some(rest) = left.checked_sub(length.iter().sum()) else {
                return Err(self.cut_off());
            };
            left = rest;
            let fits = chunk
                .reasoning
                .is_none_or(|text| self.write(text, |text| Event::Reasoning { text }))
                && chunk.text.is_none_or(|text| {
                    let plain = self.links.plain(text);
                    self.write_plain(plain)
                });
            // With nothing left, it does not wait for what the model does next.
            if !fits || (left == 0 && chunk.finished.is_none()) {
                return Err(self.cut_off());
            }
            // Only the completed call may publish a step the app can apply.
            if writing {
                self.push(Event::DocumentWriting);
            }
            if let Some(finish) = chunk.finished {
                finished = true;
                let rest = self.links.rest();
                self.write_plain(rest);
                if !wishes {
                    self.push(Event::Finish {
                        truncated: finish.truncated,
                        reason: finish.reason,
                    });
                }
            }
        }
    }

    /// Saves the reply before a step. While the database cannot be reached, it waits.
    pub async fn save_step(&mut self, deadline: Instant) -> Result<(), Outcome> {
        let stop = self.active.stop.clone();
        for attempt in 0..SAVE_TRIES {
            tokio::select! {
                () = stop.cancelled() => return Err(Outcome::Stopped),
                () = sleep(Duration::from_millis(500) * attempt * attempt) => {}
            }
            match timeout_at(deadline, self.save()).await {
                Ok(Ok(true)) => return Ok(()),
                Ok(Ok(false)) => return Err(Outcome::Stopped),
                Ok(Err(error)) if error.kind == ErrorKind::Service => {}
                Ok(Err(error)) => return Err(Outcome::Failed(error.kind)),
                Err(_) => return Err(Outcome::Failed(ErrorKind::Timeout)),
            }
        }
        Err(Outcome::Failed(ErrorKind::Service))
    }

    /// Carries out a search. Returns what the next call of the model has to know.
    async fn search(
        &mut self,
        wish: Wish,
        exchange: &Exchange,
        deadline: Instant,
    ) -> Result<[Value; 2], Outcome> {
        let (query, shortened) = wish.query();
        let usage = self.active.log.borrow().usage();
        self.push(Event::Search {
            query: query.clone(),
            shortened,
            usage,
        });
        // Before the query leaves, so that the user finds it whatever happens then.
        // Without a database it does not leave: nobody could count it.
        if matches!(self.save().await, Ok(false)) {
            return Err(Outcome::Stopped);
        }
        let work = async { tokio::join!(self.find(&query), self.add_receipt(exchange)) };
        let (found, ()) = tokio::select! {
            () = self.active.stop.cancelled() => return Err(Outcome::Stopped),
            done = timeout_at(deadline, work) => {
                done.map_err(|_| Outcome::Failed(ErrorKind::Timeout))?
            }
        };
        let first = self.active.log.borrow().sources() + 1;
        self.push(Event::Sources {
            found: match &found {
                Ok(pages) => Found::Sources(search::sources(first, pages)),
                Err(error) => Found::Error(*error),
            },
            results: Vec::new(),
        });
        Ok(search::messages(wish, &query, first, &found))
    }

    async fn find(&self, query: &str) -> Result<Vec<Page>, SearchError> {
        if query.is_empty() {
            return Err(SearchError::Empty);
        }
        let search = self.app.search.as_ref().ok_or(SearchError::Unreachable)?;
        let person = self.active.person();
        match store::count_search(&self.app.database.runs, person, search.per_day()).await {
            Ok(true) => search.ask(query).await,
            Ok(false) => Err(SearchError::Limit),
            Err(_) => Err(SearchError::Unreachable),
        }
    }

    pub async fn add_receipt(&self, exchange: &Exchange) {
        let gateway = &self.app.gateway;
        if let Some(receipt) = gateway.receipt(&self.credential, exchange).await {
            self.push(Event::Receipt { receipt });
        }
    }

    /// The receipt and the title. Neither can fail a reply that is complete.
    async fn finish(&mut self, exchange: &Exchange, deadline: Instant) {
        // A crash from here on loses no text.
        let _ = self.save().await;
        let gateway = &self.app.gateway;
        let title = async {
            let Some(prompt) = &self.title_prompt else {
                return;
            };
            if !matches!(self.renew_lease().await, Ok(true)) {
                return;
            }
            let work = async {
                let answer = gateway.answer(&self.credential, &self.model, prompt);
                let (answer, exchange) = answer.await.ok()?;
                // Not proven, not used.
                gateway.receipt(&self.credential, &exchange).await?;
                title::clean(&answer)
            };
            if let Ok(Some(title)) = timeout(TITLE_TIME, work).await {
                self.push(Event::Title { title });
            }
        };
        let _ = tokio::select! {
            () = self.active.stop.cancelled() => Ok(()),
            both = timeout_at(deadline, async { tokio::join!(self.add_receipt(exchange), title); }) => both,
        };
    }

    /// Saves the reply so far. False when the run was ended elsewhere.
    pub async fn save(&mut self) -> Result<bool> {
        if self.store.is_none() {
            return Ok(true);
        }
        let content = Zeroizing::new(self.active.log.borrow().record());
        self.commit_reply(&content).await
    }

    /// A desktop step must never be handed out on the no-store path.
    pub async fn commit_reply(&mut self, content: &[u8]) -> Result<bool> {
        let store = self.store.as_mut().ok_or(ErrorKind::InvalidRequest)?;
        let mut writer = Writer::begin(&self.app.database.runs, self.vault).await?;
        let running = writer
            .set_run_state(self.id, RunState::Running, None)
            .await?;
        if running.is_err() {
            return Ok(false);
        }
        write_and_commit(store, writer, self.vault, content).await?;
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
        let is_reply = |store: &ReplyStore| store.kind == RunKind::Reply;
        let ready = state == EndState::Done && self.store.as_ref().is_some_and(is_reply);
        let mut ended = Err(ErrorKind::Service.into());
        for attempt in 0..SAVE_TRIES {
            sleep(Duration::from_millis(500) * attempt * attempt).await;
            ended = self.save_end(state, error.as_ref(), &content, ready).await;
            // Only an unreachable database is worth another try.
            if !matches!(&ended, Err(error) if error.kind == ErrorKind::Service) {
                break;
            }
        }
        // Whoever hears of the end may start the next.
        drop(self.place);
        if let (true, Ok(Ok(_)), Some(store)) = (ready, &ended, &self.store) {
            push::notify(&self.app, self.vault, store.seq);
        }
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
        ready: bool,
    ) -> Result<Result<Option<i64>, RunState>> {
        let mut writer = match Writer::begin(&self.app.database.runs, self.vault).await {
            Ok(writer) => writer,
            // The vault is gone, and the run with it.
            Err(error) if error.kind == ErrorKind::NotFound => return Ok(Err(RunState::Stopped)),
            Err(error) => return Err(error),
        };
        let error = error.map(|error| error.kind);
        if let Err(stored) = writer.set_run_state(self.id, state.into(), error).await? {
            // It may have been an earlier try whose answer was lost.
            if stored != state.into() {
                return Ok(Err(stored));
            }
            let Some(store) = &mut self.store else {
                return Ok(Ok(None));
            };
            let found = store.find_lost(&mut writer).await?;
            return Ok(found.then_some(Some(store.revision)).ok_or(stored));
        }
        if ready {
            writer.is_ready();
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
    store.find_lost(&mut writer).await?;
    let before = (store.revision, store.cost);
    let begins = store.write(&mut writer, vault, content).await?;
    // Also if nobody hears that it was committed.
    store.seq = writer.seq();
    let committed = writer.commit().await;
    if committed.is_err() {
        (store.revision, store.cost) = before;
        store.unsure = Some(begins);
    }
    committed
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
    use crate::allowances::Allowance;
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
            limited: false,
        };
        writer.insert_run(run).await.unwrap();
        writer.commit().await.unwrap();
        let log = ReplyLog::new(key.1, 0, "model".into(), None);
        let allowance = Arc::<Allowance>::default();
        let active = Arc::new(ActiveRun::new(
            Owner::alice(),
            allowance.clone(),
            log,
            app.registry.room(&allowance, 1).unwrap(),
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
