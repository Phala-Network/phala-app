//! Runs: model calls that belong to the service. A client starts one, may
//! leave, and finds the reply later. A run is claimed in the database before
//! the model is called, so an id calls it once, whichever instance is asked.

use std::borrow::Cow;
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use serde::Deserialize;
use serde::de::{DeserializeSeed, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde_json::{Value, value::RawValue};
use tokio::time::{Instant, MissedTickBehavior, interval_at, sleep, timeout, timeout_at};
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use crate::access::Owner;
use crate::crypto::{ChatKey, RecordPlace};
use crate::error::{Error, ErrorKind, Result};
use crate::gateway::{Exchange, reply_request};
use crate::issuer::Issuer;
use crate::registry::{ActiveRun, Registry, Room, RunKey};
use crate::reply::{ENTRY, EndState, Event, ReplyError, ReplyHead, ReplyLog};
use crate::store::{self, NewRun, RECORD_LIMIT, Run, RunState, Writer};
use crate::{App, now_ms};

const ACTIVE_RUNS: usize = 4;
const STARTS_PER_MINUTE: i64 = 20;
/// Ids older than this are refused. Runs are kept twice as long, so an id is
/// always known for as long as it could start.
const ID_AGE: Duration = Duration::from_secs(24 * 60 * 60);
/// How far a client's clock may be ahead.
const ID_AHEAD: Duration = Duration::from_secs(5 * 60);
const MESSAGES: usize = 10_000;
const MODEL_LENGTH: usize = 256;
/// How deep JSON from a client may be nested. Every reader takes this much.
const DEPTH: usize = 64;
/// What a run needs besides its request and the reply it continues: the text,
/// its last events, and the copies made to save it.
const RUN_BYTES: usize = 4 * 1024 * 1024;
/// The request made of what came, and what that holds decoded. What came is
/// counted since it arrived.
const REQUEST_COPIES: usize = 2;
/// What the reply a run continues may hold in memory. A save copies it.
const BASE_BYTES: usize = 16 * 1024 * 1024;
const TITLE_TIME: Duration = Duration::from_secs(60);
const TITLE_EXCERPT: usize = 2000;
const TITLE_LENGTH: usize = 100;
const SAVE_TRIES: u32 = 6;

/// The messages and parts stay in the request's buffer.
#[derive(Deserialize)]
struct RunStart<'a> {
    model: String,
    #[serde(borrow)]
    messages: &'a RawValue,
    #[serde(default)]
    title: bool,
    #[serde(borrow)]
    parts: Option<&'a RawValue>,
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
    #[serde(deserialize_with = "crate::routes::wrapped_key")]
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

/// Everything a run needs besides its log.
struct Job {
    app: App,
    issuer: Arc<Issuer>,
    credential: Zeroizing<String>,
    account: Uuid,
    id: Uuid,
    model: String,
    /// The model request, until it is sent.
    request: Zeroizing<Vec<u8>>,
    title_prompt: Option<Zeroizing<String>>,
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
    owner: Owner,
    account: Uuid,
    id: Uuid,
    body: Bytes,
) -> Result<Started> {
    // A known id is answered whatever else the request holds.
    if let Some(run) = store::find_run(&app.pool, account, id).await? {
        return Ok(Started::Before(run));
    }
    check_id(id)?;
    // Before anything is built from what the client sent.
    let mut room = app.registry.room(REQUEST_COPIES * body.len() + RUN_BYTES)?;
    let prepared = prepare(&body, &app.registry, &mut room);
    if let Ok(mut body) = body.try_into_mut() {
        body.zeroize();
    }
    let Prepared {
        model,
        request,
        title_prompt,
        parts,
        store: input,
    } = prepared?;

    let mut writer = Writer::begin(&app.pool, account).await?;
    if let Some(run) = writer.run(id).await? {
        return Ok(Started::Before(run));
    }
    let target = input
        .as_ref()
        .map(|store| (store.chat_id, store.reply.record_id));
    check_load(&mut writer, target.map(|(chat, _)| chat)).await?;
    // Before the reply is written, because a row in `runs` makes it the service's.
    let mut store = None;
    let mut continued = None;
    if let Some(input) = input {
        writer.reserve_reply()?;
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
        model.clone(),
        store.as_ref().map(|(_, head)| head),
    );
    match continued {
        Some(content) => {
            reserve_base(&app.registry, &mut room, &content)?;
            log.continue_record(&content)
                .map_err(|_| ErrorKind::InvalidRequest)?;
        }
        None => log.continue_parts(parts),
    }
    let content = Zeroizing::new(log.limit().map_err(|_| ErrorKind::TooLarge)?);
    let held = 2 * log.weight() + RUN_BYTES;
    room.shrink(request.len() + held);
    let mut store = store.map(|(store, _)| store);
    if let Some(store) = &mut store {
        // From now on every device finds the reply and its run.
        store.write(&mut writer, account, &content).await?;
    }
    writer.commit().await?;

    let active = Arc::new(ActiveRun::new(owner, log, room));
    app.registry.insert((account, id), active.clone());
    let job = Job {
        app: app.clone(),
        issuer,
        credential,
        account,
        id,
        model,
        request,
        title_prompt,
        store,
        active: active.clone(),
    };
    tokio::spawn(supervise(app, (account, id), active, job.run(held)));
    Ok(Started::Now(run))
}

/// What a start asks for, checked as far as that needs no database.
struct Prepared {
    model: String,
    request: Zeroizing<Vec<u8>>,
    title_prompt: Option<Zeroizing<String>>,
    /// The reply so far of a temporary chat.
    parts: Vec<Value>,
    store: Option<StoreIn>,
}

fn prepare(body: &[u8], registry: &Registry, room: &mut Room) -> Result<Prepared> {
    #[derive(Deserialize)]
    struct Message<'a> {
        #[serde(borrow)]
        role: Cow<'a, str>,
        #[serde(borrow)]
        content: Option<&'a RawValue>,
    }
    let invalid = |_| Error::from(ErrorKind::InvalidRequest);
    let start: RunStart<'_> = serde_json::from_slice(body).map_err(invalid)?;
    if start.model.len() > MODEL_LENGTH {
        return Err(ErrorKind::InvalidRequest.into());
    }
    check_list(start.messages, MESSAGES)?;
    let messages: Vec<Message<'_>> = serde_json::from_str(start.messages.get()).map_err(invalid)?;
    if messages.is_empty() {
        return Err(ErrorKind::InvalidRequest.into());
    }
    let title_prompt = start.title.then(|| {
        let asked = messages.iter().rev().find(|message| message.role == "user");
        title_prompt(asked.and_then(|message| message.content))
    });
    let mut parts = Vec::new();
    // A stored reply is continued from its record.
    if let (Some(input), None) = (start.parts, &start.store) {
        if input.get().len() > RECORD_LIMIT {
            return Err(ErrorKind::TooLarge.into());
        }
        check_list(input, RECORD_LIMIT)?;
        reserve_base(registry, room, input.get().as_bytes())?;
        parts = serde_json::from_str(input.get()).map_err(invalid)?;
        if !parts.iter().all(Value::is_object) {
            return Err(ErrorKind::InvalidRequest.into());
        }
    }
    Ok(Prepared {
        request: reply_request(&start.model, start.messages)?,
        model: start.model,
        title_prompt,
        parts,
        store: start.store,
    })
}

/// Checks a list before anything is built from it. Its syntax is known to be
/// valid, but neither its length nor its depth is.
fn check_list(json: &RawValue, items: usize) -> Result<()> {
    let shape = Shape::of(json.get().as_bytes());
    if shape.depth > DEPTH {
        return Err(ErrorKind::InvalidRequest.into());
    }
    if shape.commas >= items {
        return Err(ErrorKind::TooLarge.into());
    }
    Ok(())
}

/// Takes the memory for a reply before it is built, and for the copy of a save.
fn reserve_base(registry: &Registry, room: &mut Room, json: &[u8]) -> Result<()> {
    let bytes = Shape::of(json).bytes;
    if bytes > BASE_BYTES {
        return Err(ErrorKind::TooLarge.into());
    }
    room.grow(registry.room(2 * bytes)?);
    Ok(())
}

/// What can be told of JSON without building it.
#[derive(Default)]
struct Shape {
    depth: usize,
    /// Of the outermost list.
    commas: usize,
    /// At most about this much memory holds it as values.
    bytes: usize,
}

impl Shape {
    fn of(json: &[u8]) -> Self {
        let mut shape = Self {
            bytes: json.len(),
            ..Self::default()
        };
        let (mut depth, mut quoted, mut escaped) = (0_usize, false, false);
        for byte in json {
            if quoted {
                match byte {
                    _ if escaped => escaped = false,
                    b'\\' => escaped = true,
                    b'"' => quoted = false,
                    _ => {}
                }
                continue;
            }
            match byte {
                b'"' => quoted = true,
                b'[' | b'{' => {
                    depth += 1;
                    shape.depth = shape.depth.max(depth);
                    shape.bytes += 4 * ENTRY;
                }
                b']' | b'}' => depth = depth.saturating_sub(1),
                b',' => {
                    shape.commas += usize::from(depth == 1);
                    shape.bytes += 2 * ENTRY;
                }
                _ => {}
            }
        }
        shape
    }
}

/// The text of a message, as much of it as a title needs. The rest is read
/// over. It takes a text, or a list of parts that may have a `text`.
struct Excerpt {
    text: Zeroizing<String>,
    chars: usize,
}

impl<'de> DeserializeSeed<'de> for &mut Excerpt {
    type Value = ();

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for &mut Excerpt {
    type Value = ();

    fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("a text or a list of parts")
    }

    fn visit_str<E>(self, text: &str) -> Result<(), E> {
        let newline = if self.chars == 0 { "" } else { "\n" };
        for char in newline.chars().chain(text.chars()) {
            if self.chars == TITLE_EXCERPT {
                break;
            }
            self.text.push(char);
            self.chars += 1;
        }
        Ok(())
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut parts: A) -> Result<(), A::Error> {
        while parts.next_element_seed(&mut *self)?.is_some() {}
        Ok(())
    }

    fn visit_map<A: MapAccess<'de>>(self, mut part: A) -> Result<(), A::Error> {
        while let Some(name) = part.next_key::<Cow<'_, str>>()? {
            if name == "text" {
                part.next_value_seed(&mut *self)?;
            } else {
                part.next_value::<IgnoredAny>()?;
            }
        }
        Ok(())
    }

    fn visit_unit<E>(self) -> Result<(), E> {
        Ok(())
    }
}

fn title_prompt(question: Option<&RawValue>) -> Zeroizing<String> {
    let mut excerpt = Excerpt {
        // Enough from the start, so that growing leaves no copy behind.
        text: Zeroizing::new(String::with_capacity(4 * TITLE_EXCERPT)),
        chars: 0,
    };
    if let Some(question) = question {
        // Of content in another form, the title sees what came before it.
        let _ = excerpt.deserialize(question);
    }
    Zeroizing::new(format!(
        "Write a title of at most six words for a chat that begins with the message below, \
         in the language of the message. Answer with the title only.\n\n{}",
        *excerpt.text
    ))
}

/// Carries a run out, and settles it however the work ends.
async fn supervise(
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
        let event = end_event(EndState::Interrupted, None);
        active.log.send_modify(|log| log.push(now_ms(), event));
    }
    app.registry.finish(key, &active);
    drop(active);
    // Whoever comes back soon can still read it.
    sleep(app.config.timing.log_kept).await;
    app.registry.release(key);
}

async fn interrupt(app: &App, (account, id): RunKey) -> Result<()> {
    let mut writer = Writer::begin(&app.pool, account).await?;
    let _ = writer
        .set_run_state(id, RunState::Interrupted, None)
        .await?;
    writer.commit().await
}

/// Forgets those of these runs whose chat or account was deleted. They stop, and
/// whoever follows them is told that they are over.
pub async fn drop_deleted(app: &App, held: &[RunKey]) -> Result<()> {
    if held.is_empty() {
        return Ok(());
    }
    for key in store::deleted_runs(&app.pool, held).await? {
        if let Some(run) = app.registry.remove(key) {
            run.stop.cancel();
            run.log.send_modify(ReplyLog::wipe);
        }
    }
    Ok(())
}

/// Stops a run and waits until what arrived is saved. An unknown id is taken,
/// so that it never starts.
pub async fn cancel(app: &App, owner: &Owner, account: Uuid, id: Uuid) -> Result<Run> {
    if let Some(run) = app.registry.get_as(owner, (account, id))? {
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
/// elsewhere or whose lease ran out.
pub async fn keep_leases(app: &App) -> Result<()> {
    drop_deleted(app, &app.registry.held()).await?;
    let held = app.registry.unfinished();
    if held.is_empty() {
        return Ok(());
    }
    let kept = store::renew_leases(&app.pool, &held, app.config.timing.lease.as_secs_f64()).await?;
    for key in held {
        if !kept.contains(&key)
            && let Some(run) = app.registry.get(key)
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
    writer.require_chat(chat).await?;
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
        let place = RecordPlace::new(account, self.chat, self.record, self.revision + 1);
        let sealed = self.key.seal(place, content);
        writer
            .write_reply(self.chat, self.record, self.revision, &sealed, self.size)
            .await?;
        self.revision += 1;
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
    /// `held` is what the run holds once its request is sent.
    async fn run(mut self, held: usize) {
        let deadline = Instant::now() + self.app.config.timing.run_limit;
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
        let (key, lease) = ((self.account, self.id), self.app.config.timing.lease);
        let kept = store::renew_leases(&self.app.pool, &[key], lease.as_secs_f64()).await?;
        Ok(!kept.is_empty())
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Timing;
    use serde_json::json;
    use sqlx::PgPool;

    #[sqlx::test]
    async fn a_run_whose_work_panics_is_over(pool: PgPool) {
        let account = store::open_account(&pool, "redpill", "alice")
            .await
            .unwrap();
        let timing = Timing {
            log_kept: Duration::ZERO,
            ..Timing::default()
        };
        let app = App::idle(pool.clone(), timing);
        let key = (account.id, Uuid::now_v7());
        let mut writer = Writer::begin(&pool, key.0).await.unwrap();
        let run = NewRun {
            id: key.1,
            reply: None,
            instance: "here",
            state: RunState::Running,
            lease_seconds: 60.0,
        };
        writer.insert_run(run).await.unwrap();
        writer.commit().await.unwrap();
        let log = ReplyLog::new(key.1, 0, "model".into(), None);
        let active = Arc::new(ActiveRun::new(
            Owner::alice(),
            log,
            app.registry.room(1).unwrap(),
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

    #[test]
    fn memory_is_taken_before_a_reply_is_built() {
        const MIB: usize = 1024 * 1024;
        let registry = Registry::with_memory(8 * MIB, 0);
        let kind = |parts: String| {
            let body = format!(r#"{{"model":"m","messages":[{{"role":"user"}}],"parts":{parts}}}"#);
            let mut room = registry.room(0).unwrap();
            let prepared = prepare(body.as_bytes(), &registry, &mut room);
            let parts = prepared.map(|prepared| Value::Array(prepared.parts));
            let left = registry.room(8 * MIB).is_ok();
            (parts.map_err(|error| error.kind), left)
        };
        let small = |count: usize| format!("[{}{{}}]", r#"{"":0},"#.repeat(count));
        // More than the instance has now, and more than a reply may ever hold.
        assert_eq!(kind(small(10_000)).0, Err(ErrorKind::Service));
        assert_eq!(kind(small(50_000)).0, Err(ErrorKind::TooLarge));
        let (parts, left) = kind(small(1000));
        assert!(!left, "the memory is held");
        // What was taken covers what was built.
        let mut log = ReplyLog::new(Uuid::nil(), 0, String::new(), None);
        let empty = log.weight();
        let Ok(Value::Array(parts)) = parts else {
            panic!("the parts fit")
        };
        log.continue_parts(parts);
        assert!(log.weight() - empty <= Shape::of(small(1000).as_bytes()).bytes);
    }

    #[test]
    fn a_title_sees_the_beginning_of_the_question() {
        let excerpt = |content: Value| {
            let content = RawValue::from_string(content.to_string()).unwrap();
            let prompt = title_prompt(Some(&content));
            prompt.split_once("\n\n").unwrap().1.to_owned()
        };
        assert_eq!(excerpt(json!("a \"b\"\n c")), "a \"b\"\n c");
        let image = json!({ "type": "image_url", "image_url": { "url": "data:" } });
        let parts = json!([{ "type": "text", "text": "one" }, image, { "text": "two" }]);
        assert_eq!(excerpt(parts), "one\ntwo");
        assert_eq!(excerpt(Value::Null), "");
        let long = vec![json!({ "text": "é".repeat(1500) }); 100];
        assert_eq!(excerpt(long.into()).chars().count(), TITLE_EXCERPT);
    }

    #[test]
    fn a_list_is_checked_before_it_is_built() {
        let check = |json: String| {
            let json = RawValue::from_string(json).unwrap();
            check_list(&json, 3).map_err(|error| error.kind)
        };
        let nested = |depth: usize| format!("{}{}", "[".repeat(depth), "]".repeat(depth));
        assert_eq!(check(nested(DEPTH)), Ok(()));
        assert_eq!(check(nested(DEPTH + 1)), Err(ErrorKind::InvalidRequest));
        assert_eq!(
            check(r#"["[[,,\\", "\",,", {"a":[1,2,3,4]}]"#.into()),
            Ok(())
        );
        assert_eq!(check("[1,2,3,4]".into()), Err(ErrorKind::TooLarge));
    }
}
