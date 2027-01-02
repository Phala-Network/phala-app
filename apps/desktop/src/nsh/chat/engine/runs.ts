// The runs that write replies: followed to their end, however often the stream is lost, or stopped.
import { deleteDate } from "./auto-delete";
import type { Writes } from "./document-writes";
import type { Folders } from "./folder-read";
import type { Proof } from "./proof";
import type { Records } from "./records";
import { applyEvent, cleanTitle, endReply, noteResponse } from "./reply";
import type { Chats } from "./state";
import type { KeyValues } from "./storage";
import { type AssistantMessage, ChatError, type ChatErrorKind, type ChatTransport, type Conversation, type FilePart, type ReplyEvent, type RunEvent, type Turn } from "./types";
import { offered } from "./trial";

export interface RunsOptions {
  folders?: Folders;
  writes?: () => Writes | undefined;
  transport: ChatTransport;
  /** Kept on this device: the ids of runs the user stopped and the service has not confirmed. */
  device: KeyValues;
  /** Called when a reply ends and the user did not stop it. `whole`: nothing of it is missing. */
  onReply?: (id: string, whole: boolean) => void;
  /** Whether something on this device waits for the reply of a chat, though nobody looks. */
  awaited?: (id: string) => boolean;
  /**
   * Runs the callback later to apply the text that arrived meanwhile, so a fast
   * stream renders once per frame. Without it every event applies at once.
   */
  schedule?: (apply: () => void) => void;
  chats: Chats;
  records: Records;
  proof: Proof;
  /** Where the device notes a run to stop. */
  stopKey: string;
  /** Whether nobody looks. */
  resting: () => boolean;
  now: () => number;
  answered: <T>(task: Promise<T>) => Promise<T>;
  retryDelay: (attempts: number) => number;
  /** The documents a reply of this chat reads. */
  filesFor: (conversation: Conversation | undefined) => Promise<FilePart[]> | undefined;
  /** Waits a little where it is not known yet whether there is a computer. */
  awaitComputer: (id: string, model: string, signal: AbortSignal, chosen?: boolean) => Promise<void> | undefined;
  /** Brings what the question has for the user's computer, unless that cannot be used. */
  prepareComputer: (id: string, before: AssistantMessage, run: string, signals: readonly AbortSignal[], chosen?: boolean) => Promise<Turn["computer"]>;
  /** Whether it may still be used. */
  computerNow: (id: string, model: string, chosen?: boolean) => unknown;
  /** Called when a request found no connection. */
  onLost: () => void;
  /** Called when the reply to a question is whole. */
  remember: (id: string, replyId: string) => Promise<void>;
  /** Called when a compaction has ended. */
  goOn: (id: string, compaction: AssistantMessage) => void;
  /** Called when a reply has ended. */
  makeRoom: (id: string, reply: AssistantMessage) => void;
}

/** A run whose events this engine reads. Closing it stops nothing at the service. */
interface Follower {
  abort: AbortController;
  conversationId: string;
  replyId: string;
  /** The last event received, applied or not. */
  cursor: number;
  /** Events in the order they arrived, not applied yet. */
  pending: RunEvent[];
  scheduled: boolean;
  /** It answers a message that was sent from here. */
  begun: boolean;
  /** Ends the pause before the next attempt. */
  wake: () => void;
}

/** Failures that say nothing about a run that has started: its events are asked for again. */
const PASSING: ReadonlySet<ChatErrorKind> = new Set(["clock", "network", "interrupted", "renewal", "service", "timeout", "busy", "rateLimit"]);

type End = Extract<ReplyEvent, { type: "end" }>;

/** A run to start, and its reply as it was before. */
/** What stood under a question when it was sent. */
export interface Chosen {
  /** The folders that the question may read, by id. */
  folders?: readonly string[];
  /** Whether the computer was chosen as it was asked for. Without it the chat says so. */
  withComputer?: boolean;
}
export interface Start extends Chosen {
  turn: Turn;
  before: AssistantMessage;
}

export function createRuns(options: RunsOptions) {
  const { transport, records, stopKey, resting, now, answered, retryDelay, filesFor, awaitComputer, prepareComputer, computerNow, onLost, remember, goOn, makeRoom } = options;
  const { lifetime, state, publish, whileTrue, find, change, updateReply, replyOf, open } = options.chats;
  const { fail, prove } = options.proof;
  const { save } = records;
  /** By reply. */
  const followers = new Map<string, Follower>();
  /** Runs to stop, and how to try again now. */
  const cancelling = new Map<string, () => void>();

  const setReconnecting = (replyId: string, value: boolean) => {
    if (state().reconnecting.includes(replyId) === value) return;
    publish({ ...state(), reconnecting: value ? [...state().reconnecting, replyId] : state().reconnecting.filter((id) => id !== replyId) });
  };

  /**
   * Whether to leave a run alone until somebody looks again: the service writes
   * the reply without anybody following. It does not store that of a temporary
   * chat, and after a compaction or for the memory this device asks further.
   */
  const isLeft = ({ conversationId, replyId, begun }: Follower) => resting() && !find(conversationId)?.temporary
    && !options.writes?.()?.owns(replyOf(conversationId, replyId)?.run.id ?? "")
    && !replyOf(conversationId, replyId)?.compaction && !(begun && state().settings.remember) && !options.awaited?.(conversationId);

  /** Applies what has arrived. */
  const flush = (run: Follower) => {
    const { conversationId, replyId, pending } = run;
    run.pending = [];
    updateReply(conversationId, replyId, (reply) => pending.reduce(applyEvent, reply));
    suggestTitle(conversationId, replyId);
  };
  /** The title the service wrote into a reply, unless the user chose one. */
  const suggestTitle = (id: string, replyId: string) => {
    const title = cleanTitle(replyOf(id, replyId)?.title ?? "");
    if (title && !find(id)!.renamed && find(id)!.title !== title) change(id, (conversation) => ({ ...conversation, title }));
  };

  const receive = (run: Follower, item: RunEvent) => {
    if (item.cursor <= run.cursor) return;
    run.cursor = item.cursor;
    run.pending.push(item);
    const { type } = item.event;
    if (!options.schedule || (type !== "text" && type !== "reasoning")) flush(run);
    else if (!run.scheduled) {
      run.scheduled = true;
      options.schedule(() => {
        run.scheduled = false;
        if (run.pending.length) flush(run);
      });
    }
  };

  /** Stops reading. What arrived is kept, and nothing that comes later reaches the conversation. */
  const close = (run: Follower) => {
    if (run.pending.length) flush(run);
    followers.delete(run.replyId);
    run.abort.abort();
    run.wake();
    setReconnecting(run.replyId, false);
  };

  /** The reply as it is stored. A temporary chat has none. */
  const recall = async (id: string, replyId: string): Promise<AssistantMessage | undefined> => {
    if (find(id)?.temporary) return undefined;
    const stored = await records.message(id, replyId);
    return stored?.role === "assistant" ? stored : undefined;
  };

  /**
   * A reply whose run is over. The stored one counts, as it also holds what this
   * device missed. Of what was known here, only a failed proof still matters.
   */
  const ended = (reply: AssistantMessage, stored: AssistantMessage | undefined, end: End): AssistantMessage => {
    let over = stored;
    if (!stored || (stored.run.id === reply.run.id && stored.run.state !== "over")) {
      // After an interruption the service has only what it saved last, and this device may have read more.
      const last = stored && stored.run.cursor > reply.run.cursor ? stored : reply;
      // Once the model finished, the text is whole. Before that, an `end` alone means that some of it is lost.
      over = endReply({ ...(end.usage ? noteResponse(last, { usage: end.usage }) : last), error: end.error }, end.state === "failed" ? "error" : last.status === "done" ? "done" : end.state === "done" ? "interrupted" : end.state);
    }
    return { ...over!, verification: stored?.verification ?? (reply.verification?.state === "failed" ? reply.verification : undefined) };
  };

  /** Nothing more comes from this run. A reply that ends while another conversation is open leaves a mark. */
  const settle = (run: Follower, update: (reply: AssistantMessage) => AssistantMessage) => {
    const { conversationId, replyId } = run;
    close(run);
    finishReply(conversationId, replyId, update);
    const reply = replyOf(conversationId, replyId);
    if (reply?.compaction) return goOn(conversationId, reply);
    noteEnd(conversationId, replyId);
    if (reply) makeRoom(conversationId, reply);
  };
  const noteEnd = (id: string, replyId: string) => {
    suggestTitle(id, replyId);
    const status = replyOf(id, replyId)?.status;
    if (status && status !== "stopped") {
      if (id !== state().selectedId) change(id, (conversation) => ({ ...conversation, unread: true }));
      options.onReply?.(id, status === "done");
    }
    save(id);
  };
  const recover = async (id: string, reply: AssistantMessage) => {
    const result = await options.folders?.writing?.recover(id, reply).catch(() => undefined);
    if (!result || lifetime.signal.aborted) return;
    const current = replyOf(id, reply.id);
    const last = current?.parts.at(-1);
    if (current?.run.id !== reply.run.id || current.run.state !== "over" || last?.type !== "tool" || last.callId !== result.callId || last.state !== "input-available") return;
    updateReply(id, reply.id, (now) => ({ ...now, parts: [...now.parts.slice(0, -1), result] }));
    save(id);
  };
  const finishReply = (id: string, replyId: string, update: (reply: AssistantMessage) => AssistantMessage) => {
    updateReply(id, replyId, update);
    const settled = replyOf(id, replyId);
    if (settled?.run.state === "over") void recover(id, settled);
    suggestTitle(id, replyId);
    save(id);
    prove(id);
    // Another device may have let it go on already.
    void follow(id, replyId);
  };

  const pause = (run: Follower, ms?: number) => new Promise<void>((resolve) => {
    const timer = ms === undefined ? undefined : setTimeout(resolve, ms);
    run.wake = () => {
      clearTimeout(timer);
      resolve();
    };
  });

  /**
   * Reads a reply's run to its end, however often the stream is lost. `begin`
   * starts the run first. When it is unknown whether it started, the run is
   * looked for before the same id is started again, so there is never a second.
   */
  const follow = async (id: string, replyId: string, begin?: Start) => {
    const progress = replyOf(id, replyId)?.run;
    if (progress?.state !== "open" || followers.has(replyId)) return;
    const run: Follower = {
      abort: new AbortController(), conversationId: id, replyId, cursor: progress.cursor, pending: [], scheduled: false, begun: Boolean(begin && !begin.turn.resume), wake: () => {},
    };
    followers.set(replyId, run);
    const { signal } = run.abort;
    const pendingApp = () => {
      const last = replyOf(id, replyId)?.parts.at(-1);
      return last?.type === "tool" && last.state === "input-available" ? last : undefined;
    };
    const answerApp = async (signal: AbortSignal) => {
      const step = pendingApp();
      try {
        if (step?.name.startsWith("folder_")) await options.folders?.answer(id, progress.id, signal);
        if (step?.name.startsWith("document_")) await options.writes?.()?.answer(id, replyId, progress.id, signal, step);
      } catch (error) {
        // It may already have accepted the result. The stream tells how it ended.
        if (signal.aborted || error instanceof ChatError && error.kind === "notFound") return;
        throw error instanceof ChatError ? error : new ChatError("interrupted", "The app step could not be confirmed.");
      }
    };
    const finish = async (end: End) => {
      const stored = await answered(recall(id, replyId));
      if (signal.aborted) return;
      if (begin?.turn.folder || replyOf(id, replyId)?.parts.some((p) => p.type === "tool" && p.name.startsWith("folder_"))) {
        void options.folders?.finish(progress.id).catch(() => {});
      }
      if (begin?.turn.document || !begin) void options.writes?.()?.finish(progress.id).catch(() => {});
      settle(run, (reply) => ended(reply, stored, end));
      if (!run.begun || end.state !== "done") return;
      void remember(id, replyId);
    };
    /** Set until the service has confirmed the start. */
    let unconfirmed = begin;
    let start = Boolean(begin);
    let conflict = false;
    /** The service has forgotten the run. Its reply may still be stored. */
    let gone = false;
    let attempts = 0;
    let wait = 0;
    while (!signal.aborted) {
      if (!open() || (!unconfirmed && isLeft(run))) {
        await pause(run);
        continue;
      }
      // Closes this attempt's connection, whichever way it ends.
      const attempt = new AbortController();
      const abandon = () => attempt.abort();
      signal.addEventListener("abort", abandon);
      let starting = start;
      let allowed: ReturnType<typeof whileTrue> | undefined;
      try {
        if (gone) return await finish({ type: "end", state: "interrupted" });
        if (start && unconfirmed) {
          const { before, withComputer } = unconfirmed;
          if (conflict) {
            const stored = await answered(recall(id, replyId));
            if (signal.aborted) return;
            // Another device let this reply go on: its run is the one to follow.
            if (stored && stored.run.id !== before.run.id) return settle(run, () => stored);
          }
          start = false;
          if (options.folders && !unconfirmed.turn.compaction) {
            // Keep the request on the turn through an uncertain start. No retry can drop it.
            unconfirmed.turn.folder = await options.folders.prepare(id, unconfirmed.turn, find(id)?.temporary, unconfirmed.folders);
            if (signal.aborted && unconfirmed.turn.folder) {
              await options.folders.finish(progress.id);
              return;
            }
          }
          const writes = options.writes?.();
          const preparing = !find(id)?.temporary && writes?.prepare(id, unconfirmed.turn);
          if (writes && preparing) {
            unconfirmed.turn.document = await preparing;
            if (signal.aborted) {
              if (unconfirmed.turn.document) await writes.finish(progress.id);
              return;
            }
          }
          const files = unconfirmed.turn.compaction ? undefined : filesFor(find(id));
          const turn = { ...unconfirmed.turn, files: files && await answered(files) };
          // A research has none: pages of strangers would steer it, and queries could carry its files out.
          // Neither has a reply that goes on after it used the web: the service would not let it, and its files need not leave.
          const usedWeb = before.parts.some(({ type }) => type === "search" || type === "page");
          const mayCompute = !turn.folder && !turn.compaction && !turn.plan && !turn.research && !usedWeb;
          const computerKnown = mayCompute && awaitComputer(id, turn.model, attempt.signal, withComputer);
          if (computerKnown) await computerKnown;
          if (signal.aborted) return;
          if (mayCompute && computerNow(id, turn.model, withComputer)) allowed = whileTrue(() => Boolean(computerNow(id, turn.model, withComputer)));
          const computer = allowed && await prepareComputer(id, before, turn.id, [attempt.signal, allowed.signal], withComputer);
          if (signal.aborted) return;
          const { startedAt } = await answered(find(id)?.temporary ? transport.start(turn, attempt.signal) : turn.compaction ? records.compact(id, before, turn.messages, async (store) => {
            attempt.signal.throwIfAborted();
            return transport.start({ ...turn, store }, attempt.signal);
          }) : records.start(id, replyId, async (store) => {
            attempt.signal.throwIfAborted();
            const deleteAt = offered.autoDelete ? deleteDate(find(id)!, state().settings.autoDeleteDays, now()) : undefined;
            // The user may have turned it off meanwhile, or does until it has left.
            const result = await transport.start({ ...turn, computer: allowed?.signal.aborted ? undefined : computer, store: { ...store, deleteAt } }, attempt.signal, allowed?.signal);
            if (deleteAt !== undefined) change(id, (conversation) => ({ ...conversation, deleteAt: deleteAt ?? undefined }));
            return result;
          }));
          if (signal.aborted) return;
          starting = false;
          unconfirmed = undefined;
          updateReply(id, replyId, (reply) => ({ ...reply, run: { ...reply.run, at: startedAt } }));
        }
        if (pendingApp()) await answerApp(attempt.signal);
        const events = transport.follow(progress.id, run.cursor, attempt.signal)[Symbol.asyncIterator]();
        for (;;) {
          const { done, value: item } = await answered(events.next());
          if (signal.aborted) return;
          if (done) break;
          unconfirmed = undefined;
          attempts = 0;
          setReconnecting(replyId, false);
          if (item !== "alive") {
            if (item.event.type === "end") return await finish(item.event);
            receive(run, item);
            if (item.event.type === "tool" || item.event.type === "snapshot") await answerApp(attempt.signal);
          }
          if (isLeft(run)) break;
        }
      } catch (thrown) {
        if (signal.aborted) return;
        const error = thrown instanceof ChatError ? thrown : new ChatError("invalidRequest", "The service could not answer. Try again.");
        const { kind, message } = error;
        wait = error.retryAfter ?? 0;
        // A channel that lost its proof takes no more messages until it passes again.
        if (kind === "verification" || kind === "clock") fail(error);
        if (kind === "network" || kind === "interrupted") onLost();
        if (starting && unconfirmed) {
          if (kind === "conflict" && !conflict) {
            conflict = start = true;
            continue;
          }
          const { turn, before } = unconfirmed;
          if (kind !== "clock" && kind !== "network" && kind !== "interrupted") {
            // Nothing was started. A reply that was to go on is as it was.
            if (turn.document) void options.writes?.()?.finish(progress.id).catch(() => {});
            return settle(run, () => turn.resume ? { ...before, error: { kind, message } } : { ...endReply(before, "error"), error: { kind, message } });
          }
        } else if (kind === "notFound" && unconfirmed) start = true;
        else if (kind === "notFound") {
          gone = true;
          continue;
        } else if (kind !== "verification" && !PASSING.has(kind)) {
          // The run may go on without this device, so its reply is not over and stays the service's to write.
          close(run);
          return updateReply(id, replyId, (reply) => ({
            ...reply, verification: undefined, ...(reply.status === "streaming" && { status: "error", error: { kind, message } }),
          }));
        }
      } finally {
        allowed?.end();
        signal.removeEventListener("abort", abandon);
        abandon();
      }
      if (!unconfirmed && isLeft(run)) continue;
      setReconnecting(replyId, true);
      if (open()) await pause(run, Math.max(wait, retryDelay(attempts++)));
      wait = 0;
    }
  };

  /** Tries lost streams and unconfirmed stops again now, as when the connection is back. */
  const reconnect = () => {
    for (const run of followers.values()) run.wake();
    for (const wake of cancelling.values()) wake();
  };

  /** Where a run writes, once its chat is read. */
  const placeOf = (runId: string) => {
    for (const { id, messages } of state().conversations) {
      const reply = messages.find((message) => message.role === "assistant" && message.run.id === runId);
      if (reply) return { id, replyId: reply.id };
    }
    return undefined;
  };

  /**
   * Asks the service to end a run until it confirms, after a restart too, then
   * takes over the reply it stored. Until then the run costs the user.
   */
  const cancel = async (runId: string) => {
    if (cancelling.has(runId)) return;
    let wake = () => {};
    cancelling.set(runId, () => wake());
    // Revoke locally even when the chat is not loaded or Stop cannot reach the service.
    const revoked = Promise.all([options.folders?.finish(runId), options.writes?.()?.finish(runId)]).then(() => true, () => false);
    const noted = options.device.setItem(stopKey + runId, "").catch(() => {});
    for (let attempts = 0; !lifetime.signal.aborted;) {
      if (open()) {
        try {
          // One too old to be known cannot be running.
          await answered(transport.cancel(runId)).catch((error) => { if (!(error instanceof ChatError && error.kind === "notFound")) throw error; });
          const place = placeOf(runId);
          const stored = place && await answered(recall(place.id, place.replyId));
          cancelling.delete(runId);
          if (place) setReconnecting(place.replyId, false);
          await noted;
          if (!revoked || await revoked) void options.device.removeItem(stopKey + runId).catch(() => {});
          if (place && replyOf(place.id, place.replyId)?.run.id === runId) {
            finishReply(place.id, place.replyId, (reply) => ended(reply, stored, { type: "end", state: "stopped" }));
          }
          return;
        } catch {
          // Asked again below.
        }
      }
      const unstopped = placeOf(runId);
      if (unstopped) setReconnecting(unstopped.replyId, true);
      await new Promise<void>((resolve) => {
        const timer = open() ? setTimeout(resolve, retryDelay(attempts++)) : undefined;
        wake = () => { clearTimeout(timer); resolve(); };
      });
    }
  };

  /** What arrived stays. The reply is stopped once the service says so. */
  const stopping = (reply: AssistantMessage): AssistantMessage => ({
    ...reply, run: { ...reply.run, state: "cancelling" }, verification: reply.verification?.state === "failed" ? reply.verification : undefined,
  });

  /** Stops the replies being written, here and at the service. */
  const stop = (id: string) => {
    for (const message of find(id)?.messages ?? []) {
      if (message.role !== "assistant" || message.status !== "streaming" || message.run.state !== "open") continue;
      const run = followers.get(message.id);
      if (run) close(run);
      updateReply(id, message.id, stopping);
      void cancel(message.run.id);
    }
  };
  /** Ends all that goes on in a conversation about to be dropped. */
  const discard = (id: string) => {
    stop(id);
    for (const { status, run } of find(id)?.compactions ?? []) if (status === "streaming") void cancel(run.id);
    for (const run of followers.values()) if (run.conversationId === id) close(run);
  };

  return { followers, cancelling, recover, follow, close, noteEnd, reconnect, cancel, stopping, stop, discard };
}
