//! Runs: model calls that belong to the service. A client starts one, may
//! leave, and finds the reply later. A run is claimed in the database before
//! the model is called, so an id calls it once, whichever instance is asked.

use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use crate::access::Owner;
use crate::allowances::Allowance;
use crate::crypto::{ChatKey, RecordPlace};
use crate::error::{Error, ErrorKind, Result};
use crate::job::{Job, ReplyStore, supervise};
use crate::page::Links;
use crate::registry::{ActiveRun, RunKey};
use crate::reply::{ReplyHead, ReplyLog};
use crate::request::{ComputerIn, Limit, Prepared, SecretText, StoreIn, prepare, reserve_base};
use crate::research::{self, Research, Steer};
use crate::store::{self, DeleteDate, NewRun, Run, RunKind, RunState, Writer};
use crate::tools::{Tool, Tools};
use crate::workspace::Workspace;
use crate::{App, Stage, now};

/// Of runs with a limit of their own, and again of the others.
const STARTS_PER_MINUTE: i64 = 20;
/// Of these, as many are kept for runs that do not yield.
const STARTS_KEPT: i64 = 10;
/// Ids older than this are refused. Runs are kept twice as long, so an id is
/// always known for as long as it could start.
const ID_AGE: Duration = Duration::from_secs(24 * 60 * 60);
/// How far a client's clock may be ahead.
const ID_AHEAD: Duration = Duration::from_secs(5 * 60);
/// What a run needs besides its request and the reply it continues: the text,
/// its last events, and the copies made to save it.
const RUN_BYTES: usize = 4 * 1024 * 1024;
/// The request made of what came, and what that holds decoded; then the request
/// and the body that is sent. What came is counted since it arrived.
const REQUEST_COPIES: usize = 2;

/// Whether a run is new.
pub enum Started {
    Now(Run),
    Before(Run),
}

pub async fn start(
    app: App,
    credential: Zeroizing<String>,
    allowance: Arc<Allowance>,
    owner: Owner,
    (vault, id): RunKey,
    body: Bytes,
) -> Result<Started> {
    // A known id is answered whatever else the request holds.
    if let Some(run) = store::find_run(&app.database.requests, vault, id).await? {
        return Ok(Started::Before(run));
    }
    if !app.is_open() {
        return Err(Error::from(ErrorKind::Service).retry_after(1));
    }
    check_id(id)?;
    // Before anything is built from what the client sent.
    let mut room = app
        .registry
        .room(&allowance, REQUEST_COPIES * body.len() + RUN_BYTES)?;
    let prepared = prepare(&body, &app.registry, &allowance, &mut room);
    if let Ok(mut body) = body.try_into_mut() {
        body.zeroize();
    }
    let Prepared {
        kind,
        model,
        request,
        title_prompt,
        tools,
        links,
        research,
        computer,
        folder,
        parts,
        limit,
        store: input,
    } = prepared?;
    let place = match limit {
        Some(limit) => allowance.limited_run(limit.yields).await?,
        None => allowance.run()?,
    };
    let offered = |tool| match tool {
        Tool::Web(_) => app.search.is_some(),
        Tool::Computer { .. } => app.computers.is_some(),
        Tool::Document => app.documents && app.document_writes,
        Tool::Folder => folder
            .as_ref()
            .is_some_and(|f| f.batches.iter().all(|b| app.folder.contains(b))),
    };
    // Off means refused, whatever the client was told before.
    let may_research = app
        .search
        .as_ref()
        .is_some_and(|search| search.research_steps() > 0);
    // Research accepts user links without requesting an ordinary web tool.
    let may_link = app.search.as_ref().is_some_and(|search| search.links());
    if !tools.is_none_or(|tools| tools.all().all(offered))
        || (research.is_some() && !may_research)
        || (!links.is_empty() && !may_link)
    {
        return Err(ErrorKind::InvalidRequest.into());
    }
    let workspace = match computer {
        Some(ComputerIn {
            chat_id,
            key,
            files,
        }) => Some(Workspace::new(chat_id, chat_key(&key)?, files)),
        None => None,
    };
    if let Some(reasoning) = &request.reasoning {
        let check = app.gateway.check_reasoning(&credential, &model, reasoning);
        check.await?;
    }

    let mut writer = Writer::begin(&app.database.requests, vault).await?;
    if let Some(run) = writer.run(id).await? {
        return Ok(Started::Before(run));
    }
    let target = input
        .as_ref()
        .map(|store| (store.chat_id, store.reply.record_id));
    check_starts(&mut writer, limit).await?;
    if let Some((chat, _)) = target
        && writer.is_busy(chat, kind).await?
    {
        return Err(ErrorKind::Busy.into());
    }
    if research.is_some() && writer.is_researching().await? {
        return Err(ErrorKind::Busy.into());
    }
    if let Some(workspace) = &workspace {
        writer.require_open(workspace.chat).await?;
    }
    // Before the reply is written, because a row in `runs` makes it the service's.
    let mut store = None;
    let mut continued = None;
    if let Some(input) = input {
        writer.reserve_reply().await?;
        let head = ReplyHead {
            kind,
            record_id: input.reply.record_id,
            parent_id: input.reply.parent_id,
            created_at: input.reply.created_at,
        };
        let (reply_store, base) = store_input(&mut writer, vault, kind, input).await?;
        store = Some((reply_store, head));
        continued = base;
    }
    let run = writer
        .insert_run(NewRun {
            id,
            kind,
            reply: target,
            instance: &app.instance,
            state: RunState::Running,
            lease_seconds: app.timing.lease.as_secs_f64(),
            limited: limit.is_some(),
        })
        .await?;
    if research.is_some() {
        writer.mark_research(id).await?;
    }
    let mut log = ReplyLog::new(
        id,
        (run.started_at.unix_timestamp_nanos() / 1_000_000) as i64,
        model.clone(),
        store.as_ref().map(|(_, head)| head),
    );
    match continued {
        Some(content) => {
            reserve_base(&app.registry, &allowance, &mut room, &content)?;
            log.continue_record(&content)
                .map_err(|_| ErrorKind::InvalidRequest)?;
        }
        None => log.continue_parts(parts),
    }
    let tools = tools.and_then(|tools| tools.after(log.parts()));
    if folder.is_some()
        && !tools.is_some_and(|tools| {
            tools
                .all()
                .any(|tool| matches!(tool, Tool::Folder | Tool::Document))
        })
    {
        return Err(ErrorKind::InvalidRequest.into());
    }
    let mut links = match &research {
        Some(_) => research::links(links),
        None => Links::new(links),
    };
    if research.is_some()
        && log.drop_report()
        && let Some((chat, reply)) = target
    {
        let kept = writer.keep_old(chat, reply).await?;
        writer.store_bytes(kept).await?;
    }
    let research = research.map(|plan| {
        log.allow_research();
        Research::new(plan, log.parts(), &mut links)
    });
    let content = Zeroizing::new(log.limit().map_err(|_| ErrorKind::TooLarge)?);
    let more = research.as_ref().map_or(0, |_| research::RESEARCH_BYTES);
    let held = 2 * log.weight() + RUN_BYTES + more + tools.map_or(0, Tools::memory);
    room.shrink(REQUEST_COPIES * request.len() + held);
    let mut store = store.map(|(store, _)| store);
    if let Some(store) = &mut store {
        // From now on every device finds the reply and its run.
        store.write(&mut writer, vault, &content).await?;
    }
    // It may have waited long. Whoever ends the instance counts its runs.
    if !app.is_open() {
        return Err(Error::from(ErrorKind::Service).retry_after(1));
    }
    writer.commit().await?;

    let mut active = ActiveRun::new(owner, allowance, log, room);
    active.folder = folder.map(crate::folder::Folder::new);
    let active = Arc::new(active);
    if research.is_some() {
        active.steers().open();
    }
    if limit.is_some_and(|limit| limit.yields) {
        active.allowance.note_yielding(&active);
    }
    app.registry.insert((vault, id), active.clone());
    let job = Job {
        app: app.clone(),
        credential,
        vault,
        id,
        model,
        request,
        title_prompt,
        tools,
        links,
        research,
        quiet: None,
        workspace,
        limit,
        store,
        active: active.clone(),
        place,
    };
    tokio::spawn(supervise(app, (vault, id), active, job.run(held)));
    Ok(Started::Now(run))
}

/// Forgets those of these runs whose text, chat or vault was deleted. They stop,
/// and whoever follows them is told that they are over.
pub async fn drop_deleted(app: &App, held: &[RunKey]) -> Result<()> {
    if held.is_empty() {
        return Ok(());
    }
    for key in store::deleted_runs(&app.database.requests, held).await? {
        if let Some(run) = app.registry.remove(key) {
            run.stop.cancel();
            run.log.send_modify(ReplyLog::wipe);
        }
    }
    Ok(())
}

/// Stops a run and waits until what arrived is saved. An unknown id is taken,
/// so that it never starts.
pub async fn cancel(app: &App, owner: &Owner, vault: Uuid, id: Uuid) -> Result<Run> {
    if let Some(run) = app.registry.get_as(owner, (vault, id))? {
        run.stop.cancel();
        let mut log = run.log.subscribe();
        // The run holds the sender until it has ended.
        let _ = log.wait_for(ReplyLog::ended).await;
        let ended = store::find_run(&app.database.requests, vault, id).await?;
        return ended.ok_or_else(|| ErrorKind::NotFound.into());
    }
    let mut writer = Writer::begin(&app.database.requests, vault).await?;
    if let Some(run) = writer.run(id).await? {
        return match run.state {
            RunState::Running => Err(not_here(app, run)),
            _ => Ok(run),
        };
    }
    check_id(id).map_err(|_| ErrorKind::NotFound)?;
    check_starts(&mut writer, None).await?;
    let run = writer
        .insert_run(NewRun {
            id,
            kind: RunKind::Reply,
            reply: None,
            instance: &app.instance,
            state: RunState::Stopped,
            lease_seconds: 0.0,
            limited: false,
        })
        .await?;
    writer.delete_run_files(id).await?;
    writer.commit().await?;
    Ok(run)
}

/// Tells a research what the user adds, or that they want the report now. It takes
/// that up before its next call of the model.
pub async fn steer(app: &App, owner: &Owner, vault: Uuid, id: Uuid, steer: Steer) -> Result<()> {
    if let Some(run) = app.registry.get_as(owner, (vault, id))? {
        return Ok(run.steers().add(steer)?);
    }
    match store::find_run(&app.database.requests, vault, id).await? {
        Some(run) if run.state == RunState::Running => Err(not_here(app, run)),
        _ => Err(ErrorKind::NotFound.into()),
    }
}

/// Why a running run cannot be followed or stopped here.
pub fn not_here(app: &App, run: Run) -> Error {
    if run.instance == app.instance {
        // Claimed a moment ago, and not in the registry yet.
        Error::from(ErrorKind::Service).retry_after(1)
    } else {
        Error::from(ErrorKind::WrongInstance).about(run)
    }
}

/// Keeps the leases of this instance's runs, and stops those that were ended
/// elsewhere or whose lease ran out. Then looks whether the instance is to drain.
pub async fn keep_leases(app: &App) -> Result<()> {
    // First, because nothing may keep it waiting.
    let unfinished = app.registry.unfinished();
    if !unfinished.is_empty() {
        let (leases, lease) = (&app.database.leases, app.timing.lease);
        let lost = store::renew_leases(leases, &unfinished, lease.as_secs_f64()).await?;
        for run in lost.into_iter().filter_map(|key| app.registry.get(key)) {
            run.stop.cancel();
        }
    }
    let dropped = drop_deleted(app, &app.registry.held()).await;
    // Counted only once nothing new starts, so that 0 means it is empty.
    let unfinished = (!app.is_open()).then(|| app.registry.unfinished().len() as i32);
    let drains = store::drains(&app.database.leases, &app.instance, unfinished).await?;
    app.enter(if drains { Stage::Draining } else { Stage::Open });
    dropped
}

/// A client-made UUIDv7 from the last 24 hours.
pub fn check_id(id: Uuid) -> Result<()> {
    let invalid = || Error::from(ErrorKind::InvalidRequest);
    let made = match (id.get_version_num(), id.get_timestamp()) {
        (7, Some(time)) => Duration::from_secs(time.to_unix().0),
        _ => return Err(invalid()),
    };
    let now = Duration::from_secs(now());
    if made + ID_AGE < now || made > now + ID_AHEAD {
        return Err(invalid());
    }
    Ok(())
}

async fn check_starts(writer: &mut Writer, limit: Option<Limit>) -> Result<()> {
    let kept = match limit {
        Some(Limit { yields: true, .. }) => STARTS_KEPT,
        _ => 0,
    };
    if writer.recent_starts(limit.is_some()).await? >= STARTS_PER_MINUTE - kept {
        return Err(Error::from(ErrorKind::RateLimit).retry_after(60));
    }
    Ok(())
}

fn chat_key(text: &SecretText) -> Result<ChatKey> {
    let mut key = Zeroizing::new([0; 32]);
    if BASE64.decode_slice(&text.0, &mut key[..]) != Ok(32) {
        return Err(ErrorKind::InvalidRequest.into());
    }
    Ok(ChatKey::new(key))
}

/// Writes what the client sealed. Returns where the reply goes, and the content
/// of the reply that the run continues.
async fn store_input(
    writer: &mut Writer,
    vault: Uuid,
    kind: RunKind,
    input: StoreIn,
) -> Result<(ReplyStore, Option<Zeroizing<Vec<u8>>>)> {
    let invalid = || Error::from(ErrorKind::InvalidRequest);
    let key = chat_key(&input.chat_key)?;
    let chat = input.chat_id;
    if let Some(new) = &input.new_chat {
        writer
            .create_chat(chat, &new.wrapped_key, new.key_version)
            .await?;
    }
    writer.require_open(chat).await?;
    if let (RunKind::Compaction, Some(read_to)) = (kind, input.read_to) {
        writer.require_unerased(chat, read_to).await?;
    }
    if let Some(delete_at) = input.delete_at {
        let date = DeleteDate {
            id: chat,
            delete_at,
        };
        writer.set_delete_dates(&[date]).await?;
    }
    for record in &input.records {
        if record.id == input.reply.record_id {
            return Err(invalid());
        }
        // A record that does not open would be lost to every device.
        key.open(
            RecordPlace::new(vault, chat, record.id, record.revision),
            &record.ciphertext,
        )
        .map_err(|_| invalid())?;
        writer
            .write_record(chat, record.id, record.revision, &record.ciphertext)
            .await?;
    }
    let current = writer.record(chat, input.reply.record_id).await?;
    let revision = input.reply.base_revision;
    let (next, cost) = store::after(&current);
    if next != Some(revision + 1) {
        return Err(store::conflict(current));
    }
    // A summary is no reply, and is never written anew.
    if current.as_ref().is_some_and(|record| record.compaction) {
        return Err(invalid());
    }
    let base = match current.and_then(|record| record.ciphertext) {
        Some(ciphertext) if input.reply.append => {
            let place = RecordPlace::new(vault, chat, input.reply.record_id, revision);
            Some(key.open(place, &ciphertext).map_err(|_| invalid())?)
        }
        None if input.reply.append => return Err(invalid()),
        // What the run writes takes its place.
        Some(_) => {
            let kept = writer.keep_old(chat, input.reply.record_id).await?;
            writer.store_bytes(kept).await?;
            None
        }
        None => None,
    };
    let store = ReplyStore {
        key,
        chat,
        record: input.reply.record_id,
        kind,
        revision,
        cost,
        seq: 0,
        unsure: None,
    };
    Ok((store, base))
}
