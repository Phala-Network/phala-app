//! Runs: model calls that belong to the service. A client starts one, may
//! leave, and finds the reply later. A run is claimed in the database before
//! the model is called, so an id calls it once, whichever instance is asked.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use serde::Deserialize;
use serde_json::{Value, value::RawValue};
use tokio::sync::watch;
use tokio::time::{Instant, MissedTickBehavior, interval_at, sleep, timeout, timeout_at};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use crate::crypto::{ChatKey, RecordPlace};
use crate::error::{Error, ErrorKind, Result};
use crate::gateway::Exchange;
use crate::issuer::Issuer;
use crate::reply::{EndState, Event, ReplyError, ReplyHead, ReplyLog};
use crate::store::{self, NewRun, RECORD_LIMIT, Run, RunState, Writer};
use crate::{App, now_ms};

const ACTIVE_RUNS: usize = 4;
const STARTS_PER_MINUTE: i64 = 20;
/// Ids older than this are refused. Runs are kept twice as long, so an id is
/// always known for as long as it could start.
const ID_AGE: Duration = Duration::from_secs(24 * 60 * 60);
/// How far a client's clock may be ahead.
const ID_AHEAD: Duration = Duration::from_secs(5 * 60);
/// More text than this ends the reply as cut off, so that it fits its record.
const TEXT_LIMIT: usize = 512 * 1024;
const TITLE_TIME: Duration = Duration::from_secs(60);
const TITLE_EXCERPT: usize = 2000;
const TITLE_LENGTH: usize = 100;
const SAVE_TRIES: u32 = 6;

#[derive(Deserialize)]
pub struct RunStart {
    model: String,
    messages: Vec<Box<RawValue>>,
    #[serde(default)]
    title: bool,
    #[serde(default)]
    parts: Vec<Value>,
    store: Option<StoreIn>,
}

#[derive(Deserialize)]
struct StoreIn {
    chat_id: Uuid,
    chat_key: SecretText,
    new_chat: Option<ChatKeyIn>,
    reply: ReplyIn,
    #[serde(default)]
    records: Vec<RecordIn>,
}

/// Wiped when dropped.
#[derive(Deserialize)]
#[serde(transparent)]
struct SecretText(String);

impl Drop for SecretText {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

#[derive(Deserialize)]
pub struct ChatKeyIn {
    #[serde(deserialize_with = "crate::routes::from_base64")]
    pub wrapped_key: Vec<u8>,
    pub key_version: i32,
}

#[derive(Deserialize)]
struct ReplyIn {
    record_id: Uuid,
    parent_id: Uuid,
    created_at: i64,
    #[serde(default)]
    base_revision: i64,
    #[serde(default)]
    append: bool,
}

#[derive(Deserialize)]
struct RecordIn {
    id: Uuid,
    revision: i64,
    #[serde(deserialize_with = "crate::routes::from_base64")]
    ciphertext: Vec<u8>,
}

/// Where a run's reply is stored.
struct ReplyStore {
    key: ChatKey,
    chat: Uuid,
    record: Uuid,
    /// The last revision written, and its size.
    revision: i64,
    size: usize,
}

/// A run this instance holds, until some time after its end.
pub struct ActiveRun {
    pub log: watch::Sender<ReplyLog>,
    /// Asks the run to end.
    stop: CancellationToken,
}

type RunKey = (Uuid, Uuid);

#[derive(Default)]
pub struct Registry(Mutex<HashMap<RunKey, Arc<ActiveRun>>>);

impl Registry {
    fn runs(&self) -> MutexGuard<'_, HashMap<RunKey, Arc<ActiveRun>>> {
        self.0.lock().expect("the registry lock is never poisoned")
    }

    pub fn get(&self, account: Uuid, id: Uuid) -> Option<Arc<ActiveRun>> {
        self.runs().get(&(account, id)).cloned()
    }

    fn unfinished(&self) -> Vec<RunKey> {
        let runs = self.runs();
        let open = runs.iter().filter(|(_, run)| !run.log.borrow().ended());
        open.map(|(key, _)| *key).collect()
    }
}

/// Everything a run needs besides its log.
struct Job {
    app: App,
    issuer: Arc<Issuer>,
    credential: Zeroizing<String>,
    account: Uuid,
    id: Uuid,
    start: RunStart,
    store: Option<ReplyStore>,
    active: Arc<ActiveRun>,
}

/// Whether a run is new.
pub enum Started {
    Now(Run),
    Before(Run),
}

pub async fn start(
    app: App,
    issuer: Arc<Issuer>,
    credential: Zeroizing<String>,
    account: Uuid,
    id: Uuid,
    mut start: RunStart,
) -> Result<Started> {
    check_id(id)?;
    if start.messages.is_empty() {
        return Err(ErrorKind::InvalidRequest.into());
    }
    let mut writer = Writer::begin(&app.pool, account).await?;
    if let Some(run) = writer.run(id).await? {
        return Ok(Started::Before(run));
    }
    let target = start
        .store
        .as_ref()
        .map(|store| (store.chat_id, store.reply.record_id));
    check_load(&mut writer, target.map(|(chat, _)| chat)).await?;
    // Before the reply is written, because a row in `runs` makes it the service's.
    let mut store = None;
    let mut continued = None;
    if let Some(input) = start.store.take() {
        let head = ReplyHead {
            record_id: input.reply.record_id,
            parent_id: input.reply.parent_id,
            created_at: input.reply.created_at,
        };
        let (reply_store, base) = store_input(&mut writer, account, input).await?;
        store = Some((reply_store, head));
        continued = base;
    }
    let run = writer
        .insert_run(NewRun {
            id,
            reply: target,
            instance: &app.config.instance,
            state: RunState::Running,
            lease_seconds: app.config.timing.lease.as_secs_f64(),
        })
        .await?;
    let mut log = ReplyLog::new(
        id,
        (run.started_at.unix_timestamp_nanos() / 1_000_000) as i64,
        start.model.clone(),
        store.as_ref().map(|(_, head)| head),
    );
    log.continue_parts(std::mem::take(&mut start.parts));
    if let Some(content) = continued {
        log.continue_record(&content)
            .map_err(|_| ErrorKind::InvalidRequest)?;
    }
    let mut store = store.map(|(store, _)| store);
    if let Some(store) = &mut store {
        // Checked here only: what a run then adds is limited, and always saved.
        let content = Zeroizing::new(log.record());
        if content.len() > RECORD_LIMIT {
            return Err(ErrorKind::TooLarge.into());
        }
        // From now on every device finds the reply and its run.
        store.write(&mut writer, account, &content).await?;
    }
    writer.commit().await?;

    let active = Arc::new(ActiveRun {
        log: watch::Sender::new(log),
        stop: CancellationToken::new(),
    });
    app.registry.runs().insert((account, id), active.clone());
    let job = Job {
        app,
        issuer,
        credential,
        account,
        id,
        start,
        store,
        active,
    };
    tokio::spawn(job.run());
    Ok(Started::Now(run))
}

/// Stops a run and waits until what arrived is saved. An unknown id is taken,
/// so that it never starts.
pub async fn cancel(app: &App, account: Uuid, id: Uuid) -> Result<Run> {
    if let Some(run) = app.registry.get(account, id) {
        run.stop.cancel();
        let mut log = run.log.subscribe();
        // The run holds the sender until it has ended.
        let _ = log.wait_for(ReplyLog::ended).await;
        let ended = store::find_run(&app.pool, account, id).await?;
        return ended.ok_or_else(|| ErrorKind::NotFound.into());
    }
    let mut writer = Writer::begin(&app.pool, account).await?;
    if let Some(run) = writer.run(id).await? {
        return if run.state != RunState::Running {
            Ok(run)
        } else if run.instance == app.config.instance {
            // Claimed a moment ago, and not in the registry yet.
            Err(Error::from(ErrorKind::Service).retry_after(1))
        } else {
            Err(Error::from(ErrorKind::WrongInstance).about(run))
        };
    }
    check_id(id).map_err(|_| ErrorKind::NotFound)?;
    if writer.run_load().await?.0 >= STARTS_PER_MINUTE {
        return Err(Error::from(ErrorKind::RateLimit).retry_after(60));
    }
    let run = writer
        .insert_run(NewRun {
            id,
            reply: None,
            instance: &app.config.instance,
            state: RunState::Stopped,
            lease_seconds: 0.0,
        })
        .await?;
    writer.commit().await?;
    Ok(run)
}

/// Keeps the leases of this instance's runs, and stops those that were ended
/// elsewhere, such as by deleting their chat.
pub async fn keep_leases(app: &App) -> Result<()> {
    let held = app.registry.unfinished();
    if held.is_empty() {
        return Ok(());
    }
    let kept = store::renew_leases(&app.pool, &held, app.config.timing.lease.as_secs_f64()).await?;
    for (account, id) in held {
        if !kept.contains(&(account, id))
            && let Some(run) = app.registry.get(account, id)
        {
            run.stop.cancel();
        }
    }
    Ok(())
}

/// A client-made UUIDv7 from the last 24 hours.
fn check_id(id: Uuid) -> Result<()> {
    let invalid = || Error::from(ErrorKind::InvalidRequest);
    let made = match (id.get_version_num(), id.get_timestamp()) {
        (7, Some(time)) => Duration::from_secs(time.to_unix().0),
        _ => return Err(invalid()),
    };
    let now = Duration::from_secs(now_ms().unsigned_abs() / 1000);
    if made + ID_AGE < now || made > now + ID_AHEAD {
        return Err(invalid());
    }
    Ok(())
}

async fn check_load(writer: &mut Writer, chat: Option<Uuid>) -> Result<()> {
    let (recent, active) = writer.run_load().await?;
    if recent >= STARTS_PER_MINUTE {
        return Err(Error::from(ErrorKind::RateLimit).retry_after(60));
    }
    if active.len() >= ACTIVE_RUNS || (chat.is_some() && active.contains(&chat)) {
        return Err(ErrorKind::Busy.into());
    }
    Ok(())
}

/// Writes what the client sealed. Returns where the reply goes, and the content
/// of the reply that the run continues.
async fn store_input(
    writer: &mut Writer,
    account: Uuid,
    input: StoreIn,
) -> Result<(ReplyStore, Option<Zeroizing<Vec<u8>>>)> {
    let invalid = || Error::from(ErrorKind::InvalidRequest);
    let mut key = Zeroizing::new([0; 32]);
    if BASE64.decode_slice(&input.chat_key.0, &mut key[..]) != Ok(32) {
        return Err(invalid());
    }
    let key = ChatKey::new(key);
    let chat = input.chat_id;
    if let Some(new) = &input.new_chat {
        writer
            .create_chat(chat, &new.wrapped_key, new.key_version)
            .await?;
    }
    for record in &input.records {
        if record.id == input.reply.record_id {
            return Err(invalid());
        }
        // A record that does not open would be lost to every device.
        key.open(
            RecordPlace::new(account, chat, record.id, record.revision),
            &record.ciphertext,
        )
        .map_err(|_| invalid())?;
        writer
            .write_record(chat, record.id, record.revision, &record.ciphertext)
            .await?;
    }
    let current = writer.record(chat, input.reply.record_id).await?;
    let revision = current.as_ref().map_or(0, |record| record.revision);
    if revision != input.reply.base_revision {
        return Err(store::conflict(current));
    }
    let base = match &current {
        Some(record) if input.reply.append => Some(
            key.open(
                RecordPlace::new(account, chat, record.id, revision),
                &record.ciphertext,
            )
            .map_err(|_| invalid())?,
        ),
        None if input.reply.append => return Err(invalid()),
        _ => None,
    };
    let store = ReplyStore {
        key,
        chat,
        record: input.reply.record_id,
        revision,
        size: current.map_or(0, |record| record.ciphertext.len()),
    };
    Ok((store, base))
}

impl ReplyStore {
    async fn write(&mut self, writer: &mut Writer, account: Uuid, content: &[u8]) -> Result<()> {
        let revision = self.revision + 1;
        let place = RecordPlace::new(account, self.chat, self.record, revision);
        let sealed = self.key.seal(place, content);
        writer
            .write_reply(self.chat, self.record, revision, &sealed, self.size)
            .await?;
        self.revision = revision;
        self.size = sealed.len();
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
    async fn run(mut self) {
        let deadline = Instant::now() + self.app.config.timing.run_limit;
        let outcome = self.generate(deadline).await;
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
        // Whoever holds the log can still read it.
        sleep(self.app.config.timing.log_kept).await;
        self.app.registry.runs().remove(&(self.account, self.id));
    }

    fn push(&self, event: Event) {
        let at = now_ms();
        self.active.log.send_modify(|log| log.push(at, event));
    }

    async fn generate(&mut self, deadline: Instant) -> Outcome {
        let active = self.active.clone();
        let issuer = self.issuer.clone();
        let request =
            issuer
                .gateway
                .reply(&self.credential, &self.start.model, &self.start.messages);
        let mut reply = tokio::select! {
            biased;
            () = active.stop.cancelled() => return Outcome::Stopped,
            reply = timeout_at(deadline, request) => match reply {
                Ok(Ok(reply)) => reply,
                Ok(Err(kind)) => return Outcome::Failed(kind),
                Err(_) => return Outcome::Failed(ErrorKind::Timeout),
            },
        };
        let every = self.app.config.timing.save_every;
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
            if let Some(text) = chunk.reasoning {
                self.push(Event::Reasoning { text });
            }
            if let Some(text) = chunk.text {
                self.push(Event::Text { text });
            }
            if let Some(finish) = chunk.finished {
                finished = true;
                self.push(Event::Finish {
                    truncated: finish.truncated,
                    reason: finish.reason,
                });
            } else if active.log.borrow().text_bytes() > TEXT_LIMIT {
                self.push(Event::Finish {
                    truncated: true,
                    reason: None,
                });
                return Outcome::CutOff;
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
            if !self.start.title {
                return;
            }
            let prompt = self.title_prompt();
            let answer = gateway.answer(&self.credential, &self.start.model, &prompt);
            if let Ok(Ok(answer)) = timeout(TITLE_TIME, answer).await
                && let Some(title) = clean_title(&answer)
            {
                self.push(Event::Title { title });
            }
        };
        let _ = tokio::select! {
            () = self.active.stop.cancelled() => Ok(()),
            both = timeout_at(deadline, async { tokio::join!(receipt, title); }) => both,
        };
    }

    fn title_prompt(&self) -> Zeroizing<String> {
        let question = self.start.messages.iter().rev().find_map(|message| {
            #[derive(Deserialize)]
            struct Message {
                role: String,
                content: Value,
            }
            let message: Message = serde_json::from_str(message.get()).ok()?;
            if message.role != "user" {
                return None;
            }
            match message.content {
                Value::String(text) => Some(text),
                Value::Array(parts) => Some(
                    parts
                        .iter()
                        .filter_map(|part| part["text"].as_str())
                        .collect::<Vec<_>>()
                        .join("\n"),
                ),
                _ => None,
            }
        });
        let question = question.unwrap_or_default();
        let excerpt: String = question.chars().take(TITLE_EXCERPT).collect();
        Zeroizing::new(format!(
            "Write a title of at most six words for a chat that begins with the message below, \
             in the language of the message. Answer with the title only.\n\n{excerpt}"
        ))
    }

    /// Saves the reply so far. False when the run was ended elsewhere.
    async fn save(&mut self) -> Result<bool> {
        let Some(store) = &mut self.store else {
            return Ok(true);
        };
        let content = Zeroizing::new(self.active.log.borrow().record());
        let mut writer = Writer::begin(&self.app.pool, self.account).await?;
        let running = writer
            .set_run_state(self.id, RunState::Running, None)
            .await?;
        if running.is_err() {
            return Ok(false);
        }
        write_and_commit(store, writer, self.account, &content).await?;
        Ok(true)
    }

    /// Saves the reply and the end of the run together, then tells followers.
    async fn end(&mut self, state: EndState, error: Option<ReplyError>) {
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
        let event = match ended {
            Ok(Ok(revision)) => Event::End {
                state,
                error,
                revision,
                usage: self.active.log.borrow().usage(),
            },
            // Ended elsewhere: its chat or account is gone, or its lease ran out.
            Ok(Err(RunState::Interrupted)) => end_event(EndState::Interrupted, None),
            Ok(Err(_)) => end_event(EndState::Stopped, None),
            Err(error) => {
                tracing::error!(kind = ?error.kind, "a reply could not be saved");
                end_event(EndState::Failed, Some(error.kind.into()))
            }
        };
        // The key and the credential are not needed any more.
        self.store = None;
        self.credential.zeroize();
        self.start.messages.clear();
        self.active.log.send_modify(|log| log.push(at, event));
    }

    async fn save_end(
        &mut self,
        state: EndState,
        error: Option<&ReplyError>,
        content: &[u8],
    ) -> Result<Result<Option<i64>, RunState>> {
        let mut writer = match Writer::begin(&self.app.pool, self.account).await {
            Ok(writer) => writer,
            // The account is gone, and the run with it.
            Err(error) if error.kind == ErrorKind::NotFound => return Ok(Err(RunState::Stopped)),
            Err(error) => return Err(error),
        };
        let state = match state {
            EndState::Done => RunState::Done,
            EndState::Stopped => RunState::Stopped,
            EndState::Failed => RunState::Failed,
            EndState::Interrupted => RunState::Interrupted,
        };
        let error = error.map(|error| error.kind);
        if let Err(state) = writer.set_run_state(self.id, state, error).await? {
            return Ok(Err(state));
        }
        match &mut self.store {
            Some(store) => {
                write_and_commit(store, writer, self.account, content).await?;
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
    account: Uuid,
    content: &[u8],
) -> Result<()> {
    let before = (store.revision, store.size);
    let written = match store.write(&mut writer, account, content).await {
        Ok(()) => writer.commit().await,
        Err(error) => Err(error),
    };
    if written.is_err() {
        (store.revision, store.size) = before;
    }
    written
}

pub fn end_event(state: EndState, error: Option<ReplyError>) -> Event {
    Event::End {
        state,
        error,
        revision: None,
        usage: None,
    }
}

fn clean_title(answer: &str) -> Option<String> {
    let line = answer
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    Some(line.chars().take(TITLE_LENGTH).collect())
}
