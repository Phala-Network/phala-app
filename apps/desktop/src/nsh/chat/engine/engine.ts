// Conversations and the runs that answer in them. No UI, storage or platform code.
import { dateFits, deleteDate } from "./auto-delete";
import { isUsable, nextToCover, shortened } from "./compaction";
import { uuidv7 } from "./ids";
import { askMemory, memoryText, ownWords, withAnswer } from "./memory";
import { passagesOf } from "./quote";
import { createRecords } from "./records";
import { applyEvent, beginRun, changeReply, cleanTitle, cutTitle, endReply, noteResponse, receiptsToCheck, weakest } from "./reply";
import { BIN, type ChatStorage, type HeadChange, type KeyValues } from "./storage";
import { activePath, append, attachmentsOf, choose, eraseFrom, reveal, textOf, versionsOf, withFollowing } from "./tree";
import {
  CHANNEL_CHECKS, ChatError, type AssistantMessage, type Attachment, type ChannelProof, type ChatErrorKind, type ChatState, type ChatTransport, type Conversation,
  type ChatSettings, type FilePart, type Memory, type Message, type MessagePart, type Project, type ProjectFile, type WholeProject, type ReplyEvent, type RunEvent, type Turn, type UserMessage, type Verification,
} from "./types";

interface EngineOptions {
  transport: ChatTransport;
  storage: ChatStorage;
  /** The account's id at the service, under which the settings are stored. */
  account: string;
  /** Kept on this device: the ids of runs the user stopped and the service has not confirmed. */
  device: KeyValues;
  /** Called with each new state; states are never changed in place. */
  onChange: (state: ChatState) => void;
  /** Tokens a model reads, when the catalog says so. Without it a chat is not summarised. */
  contextLength?: (model: string) => number | undefined;
  /** Called once a message the user sent is stored in its chat. */
  onStored?: (messageId: string) => void;
  /** Called when a reply ends and the user did not stop it. `whole`: nothing of it is missing. */
  onReply?: (id: string, whole: boolean) => void;
  /**
   * Runs the callback later to apply the text that arrived meanwhile, so a fast
   * stream renders once per frame. Without it every event applies at once.
   */
  schedule?: (apply: () => void) => void;
  /** The pause before a lost stream is opened again, after this many attempts in a row. */
  retryDelay?: (attempts: number) => number;
  /** Whether this model can search the web now. Without it none can. */
  searches?: (model: string) => boolean;
  /** How long the user wants this model to think in this chat, empty for as usual. Without it, or without an answer, that cannot be chosen. */
  thinking?: (model: string, conversation: Conversation) => string | undefined;
  /** How long the service may say nothing at all before its stream counts as lost. */
  silence?: number;
  now?: () => number;
  newId?: () => string;
}

export interface Draft {
  /** The message's id, for a caller that has to know it. */
  id?: string;
  text: string;
  attachments?: readonly Attachment[];
}

/** Where the device notes the runs that the user stopped and the service has not confirmed. */
export const STOPS = "chat.stop.";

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
  /** Ends the pause before the next attempt. */
  wake: () => void;
}

/** The service writes at least every 15 seconds: this is three times in a row that nothing came. */
const SILENCE = 45_000;
/** Failures that say nothing about a run that has started: its events are asked for again. */
const PASSING: ReadonlySet<ChatErrorKind> = new Set(["network", "interrupted", "service", "timeout", "busy", "rateLimit"]);

type End = Extract<ReplyEvent, { type: "end" }>;

/** What a new chat is besides an ordinary one. */
type NewChat = Pick<Conversation, "temporary" | "project">;

/** The text of a file is there only when it is new. */
export type ProjectDraft = Pick<Project, "name" | "instructions"> & { files: readonly (ProjectFile & { text?: string })[] };

/** A run to start, and its reply as it was before. */
interface Start {
  turn: Turn;
  before: AssistantMessage;
}

/** A reply to write again: the messages down to it, and what should be different. */
type Again = Required<Pick<Turn, "messages" | "wish">>;

export type ChatEngine = ReturnType<typeof createChatEngine>;

export function createChatEngine(options: EngineOptions) {
  const { transport, storage } = options;
  const now = options.now ?? Date.now;
  const newId = options.newId ?? (() => crypto.randomUUID());
  const empty = (kind: NewChat = {}): Conversation => ({
    id: newId(), title: "", ...kind, createdAt: now(), updatedAt: now(), messages: [], chosen: {},
  });
  const retryDelay = options.retryDelay ?? ((attempts: number) => Math.min(10_000, 1000 * 2 ** attempts));
  /** Fails like a lost connection when no answer comes. A connection can die without a word, as after sleep. */
  const answered = <T>(task: Promise<T>) => new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ChatError("network", "The service did not answer.")), options.silence ?? SILENCE);
    task.then(resolve, reject).finally(() => clearTimeout(timer));
  });
  /** By reply. */
  const followers = new Map<string, Follower>();
  /** Runs to stop, and how to try again now. */
  const cancelling = new Map<string, () => void>();
  const stopKey = `${STOPS}${options.account}.`;
  /** How replies were asked for that are written in place of another. */
  const wishes = new Map<string, Again>();
  /** Replies that a model refused as too long, by the compaction that makes room for them. */
  const waiting = new Map<string, string>();
  /** Runs whose receipts are being checked. */
  const checking = new Set<string>();
  const lifetime = new AbortController();
  /** Chats whose messages are being read. */
  const reading = new Map<string, Promise<void>>();
  /** Texts of the projects' files, by file. */
  const texts = new Map<string, Promise<string>>();

  const first = empty();
  let latest: ChatState = {
    conversations: [first], projects: [], selectedId: first.id, channel: { state: "verifying" },
    settings: { instructions: "" }, reconnecting: [], history: { state: "loading", unreadable: 0 },
  };
  const state = () => latest;
  let check: AbortController | undefined;

  const publish = (next: ChatState) => {
    latest = next;
    if (!lifetime.signal.aborted) options.onChange(latest);
  };
  const find = (id: string) => state().conversations.find((conversation) => conversation.id === id);
  const change = (id: string, update: (conversation: Conversation) => Conversation) => publish({
    ...state(),
    conversations: state().conversations.map((conversation) => conversation.id === id ? update(conversation) : conversation),
  });
  const updateReply = (id: string, replyId: string, update: (reply: AssistantMessage) => AssistantMessage) =>
    change(id, (conversation) => changeReply(conversation, replyId, update));

  const records = createRecords({
    storage, account: options.account, find, update: change, onStored: options.onStored, shown: () => state().selectedId,
    onUnsaved: (unsaved) => {
      if (Boolean(state().history.unsaved) !== unsaved) publish({ ...state(), history: { ...state().history, unsaved: unsaved || undefined } });
    },
  });
  const { save } = records;

  const load = async () => {
    publish({ ...state(), history: { ...state().history, state: "loading", unreadable: 0 } });
    // First, so that none of these runs is followed.
    const stops = await options.device.keys().catch(() => []);
    for (const key of stops) if (key.startsWith(stopKey)) void cancel(key.slice(stopKey.length));
    try {
      const { conversations, projects, unfinished, settings, unreadable } = await records.load();
      // A chat started meanwhile stays.
      const known = new Set(state().conversations.map(({ id }) => id));
      publish({
        ...state(), settings, projects, history: { ...state().history, state: "ready", unreadable },
        conversations: [...state().conversations, ...conversations.filter(({ id }) => !known.has(id))],
      });
      renewDates();
      void watch();
      await Promise.all(unfinished.map((id) => read(id).then(() => catchUp(id))));
    } catch {
      publish({ ...state(), history: { ...state().history, state: "failed", unreadable: 0 } });
    }
  };

  let watching = false;
  /** Shows what other devices change, as long as this engine lives. */
  const watch = async () => {
    if (watching || !storage.changes) return;
    watching = true;
    for (let attempts = 0; !lifetime.signal.aborted;) {
      try {
        if (!open()) throw new ChatError("network", "There is no channel.");
        const changes = await storage.changes();
        attempts = 0;
        if (changes.length && !lifetime.signal.aborted) await take(changes);
      } catch {
        await new Promise((resolve) => setTimeout(resolve, retryDelay(attempts++)));
      }
    }
  };
  const take = async (changes: readonly HeadChange[]) => {
    const { added, projects, gone, settings } = await records.take(changes);
    const isListed = ({ id }: { id: string }) => Boolean(find(id));
    const goneHere = state().conversations.filter(({ id }) => gone.includes(id)).map(({ id }) => id);
    if (goneHere.length) drop(goneHere);
    publish({
      ...state(), settings: settings ?? state().settings,
      conversations: [...state().conversations, ...added.filter((conversation) => !isListed(conversation))],
      projects: [...state().projects.filter(({ id }) => !gone.includes(id) && !projects.some((project) => project.id === id)), ...projects],
    });
    const { selectedId } = state();
    if (find(selectedId)?.body) void read(selectedId);
    else if (changes.some(({ chat }) => chat === selectedId)) goOnWith(selectedId);
  };

  /** Another device may have changed the setting, or written while it did not know of the change. What fails is done at the next start. */
  const renewDates = () => {
    const { autoDeleteDays } = state().settings;
    if (state().conversations.every((chat) => chat.temporary || !(chat.body || chat.messages.length) || dateFits(chat, autoDeleteDays, now()))) return;
    void records.renewDates(autoDeleteDays, now()).catch(() => {});
  };

  /** A reply was being written when this chat was last saved. When it ended meanwhile, nobody has seen it. */
  const catchUp = (id: string) => {
    const conversation = find(id);
    const reply = conversation && activePath(conversation).at(-1);
    if (reply?.role === "assistant" && reply.run.state === "over") noteEnd(id, reply.id);
  };

  const projectOf = ({ project }: Conversation) => state().projects.find(({ id }) => id === project);
  /** The documents every reply of this chat reads. */
  const filesFor = (conversation: Conversation | undefined): Promise<FilePart[]> | undefined => {
    const project = conversation && projectOf(conversation);
    return project?.files.length ? Promise.all(project.files.map(async ({ textSize: _, ...file }) => {
      const text = texts.get(file.id) ?? records.projectFile(project.id, file.id);
      texts.set(file.id, text);
      text.catch(() => texts.delete(file.id));
      return { ...file, type: "file" as const, text: await text };
    })) : undefined;
  };
  const instructionsFor = (conversation: Conversation) =>
    [state().settings.instructions, projectOf(conversation)?.instructions, state().settings.remember && !conversation.temporary && memoryText(state().settings.memories ?? [])].filter(Boolean).join("\n\n") || undefined;

  /** Reads the messages of chats, once, and goes on with the runs they still wait for. */
  const read = async (...ids: string[]): Promise<void> => {
    const unread = new Set(ids.filter((id) => find(id)?.body && !reading.has(id)));
    if (unread.size) {
      const task = records.messages([...unread]).catch(() => undefined).then((found) => {
        for (const id of unread) reading.delete(id);
        publish({ ...state(), conversations: state().conversations.map((conversation) => {
          if (!unread.has(conversation.id)) return conversation;
          const { messages, compactions } = found?.get(conversation.id) ?? {};
          return messages ? { ...conversation, body: undefined, compactions, messages: messages.map((message) =>
            message.role === "assistant" && cancelling.has(message.run.id) && message.run.state === "open" ? stopping(message) : message) } : { ...conversation, body: "failed" };
        }) });
        found?.forEach((_, id) => goOnWith(id));
      });
      for (const id of unread) reading.set(id, task);
    }
    await Promise.all(ids.map((id) => reading.get(id)));
  };

  /** Follows the runs that a chat's messages still wait for, and checks the replies that are whole. */
  const goOnWith = (id: string) => {
    const { messages = [], compactions = [] } = find(id) ?? {};
    for (const message of [...messages, ...compactions]) if (message.role === "assistant" && message.run.state === "open") void follow(id, message.id);
    prove(id);
  };

  /** Without `again` a proof counts that was just made, as at the start. */
  const verify = async (again = true) => {
    check?.abort();
    const { signal } = (check = new AbortController());
    let proof: ChannelProof | undefined;
    publish({ ...state(), channel: { state: "verifying" } });
    try {
      await transport.verify(signal, (found) => {
        if (!signal.aborted) publish({ ...state(), channel: { state: "verifying", proof: (proof = found) } });
      }, again);
      if (signal.aborted) return;
      // A transport that forgets a check must not open the channel.
      const { checks } = proof ?? { checks: [] };
      if (!CHANNEL_CHECKS.every((id) => checks.some((made) => made.id === id)) || checks.some(({ passed }) => !passed)) {
        throw new ChatError("verification", "Not every check was made.");
      }
      publish({ ...state(), channel: { state: "verified", proof } });
      reconnect();
      for (const { id } of state().conversations) prove(id);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ChatError && error.kind === "network") {
        publish({ ...state(), channel: { state: "unreachable", detail: error.message, proof } });
      } else fail(error instanceof ChatError ? error.message : "The secure hardware could not be verified.", proof);
    }
  };
  /** Without a proof, what was checked earlier counts no more. */
  const fail = (detail: string, proof?: ChannelProof) => publish({ ...state(), channel: { state: "failed", detail, proof } });

  const setReconnecting = (replyId: string, value: boolean) => {
    if (state().reconnecting.includes(replyId) === value) return;
    publish({ ...state(), reconnecting: value ? [...state().reconnecting, replyId] : state().reconnecting.filter((id) => id !== replyId) });
  };

  /** Checks the receipts of the replies read so far. A reply that goes on meanwhile is checked again at its end. */
  const prove = (id: string) => {
    if (!open()) return;
    const { messages = [], compactions = [] } = find(id) ?? {};
    for (const message of [...messages, ...compactions]) if (message.role === "assistant") void proveReply(id, message);
  };
  const proveReply = async (id: string, reply: AssistantMessage) => {
    const { id: replyId, model, run, responses } = reply;
    const receipts = receiptsToCheck(reply);
    if (!receipts.length || checking.has(run.id)) return;
    checking.add(run.id);
    if (receipts.length === responses.length) updateReply(id, replyId, (current) => ({ ...current, verification: { state: "verifying" } }));
    const found = await Promise.all(receipts.map((receipt) => answered(transport.check(receipt, model, lifetime.signal)).catch((error): Verification =>
      ({ state: "unreachable", detail: error instanceof ChatError ? error.message : undefined }))));
    checking.delete(run.id);
    if (lifetime.signal.aborted || replyOf(id, replyId)?.run.id !== run.id) return;
    updateReply(id, replyId, (current) => ({ ...current, verification: weakest(responses, found) }));
    save(id);
  };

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
  const finishReply = (id: string, replyId: string, update: (reply: AssistantMessage) => AssistantMessage) => {
    updateReply(id, replyId, update);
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
      abort: new AbortController(), conversationId: id, replyId, cursor: progress.cursor, pending: [], scheduled: false, wake: () => {},
    };
    followers.set(replyId, run);
    const { signal } = run.abort;
    const finish = async (end: End) => {
      const stored = await answered(recall(id, replyId));
      if (signal.aborted) return;
      settle(run, (reply) => ended(reply, stored, end));
      if (begin && !begin.turn.resume && end.state === "done") void remember(id, replyId);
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
      if (!open()) {
        await pause(run);
        continue;
      }
      // Closes this attempt's connection, whichever way it ends.
      const attempt = new AbortController();
      const abandon = () => attempt.abort();
      signal.addEventListener("abort", abandon);
      let starting = start;
      try {
        if (gone) return await finish({ type: "end", state: "interrupted" });
        if (start && unconfirmed) {
          const { before } = unconfirmed;
          if (conflict) {
            const stored = await answered(recall(id, replyId));
            if (signal.aborted) return;
            // Another device let this reply go on: its run is the one to follow.
            if (stored && stored.run.id !== before.run.id) return settle(run, () => stored);
          }
          start = false;
          const files = unconfirmed.turn.compaction ? undefined : filesFor(find(id));
          const turn = files ? { ...unconfirmed.turn, files: await answered(files) } : unconfirmed.turn;
          if (signal.aborted) return;
          const { startedAt } = await answered(find(id)?.temporary ? transport.start(turn, attempt.signal) : turn.compaction ? records.compact(id, before, turn.messages, async (store) => {
            attempt.signal.throwIfAborted();
            return transport.start({ ...turn, store }, attempt.signal);
          }) : records.start(id, replyId, async (store) => {
            attempt.signal.throwIfAborted();
            const deleteAt = deleteDate(find(id)!, state().settings.autoDeleteDays, now());
            const result = await transport.start({ ...turn, store: { ...store, deleteAt } }, attempt.signal);
            change(id, (conversation) => ({ ...conversation, deleteAt: deleteAt ?? undefined }));
            return result;
          }));
          if (signal.aborted) return;
          starting = false;
          unconfirmed = undefined;
          updateReply(id, replyId, (reply) => ({ ...reply, run: { ...reply.run, at: startedAt } }));
        }
        const events = transport.follow(progress.id, run.cursor, attempt.signal)[Symbol.asyncIterator]();
        for (;;) {
          const { done, value: item } = await answered(events.next());
          if (signal.aborted) return;
          if (done) break;
          unconfirmed = undefined;
          attempts = 0;
          setReconnecting(replyId, false);
          if (item === "alive") continue;
          if (item.event.type === "end") return await finish(item.event);
          receive(run, item);
        }
      } catch (thrown) {
        if (signal.aborted) return;
        const error = thrown instanceof ChatError ? thrown : new ChatError("invalidRequest", "The service could not answer. Try again.");
        const { kind, message } = error;
        wait = error.retryAfter ?? 0;
        // A channel that lost its proof takes no more messages until it passes again.
        if (kind === "verification") fail(message);
        if (starting && unconfirmed) {
          if (kind === "conflict" && !conflict) {
            conflict = start = true;
            continue;
          }
          const { turn, before } = unconfirmed;
          if (kind !== "network" && kind !== "interrupted") {
            // Nothing was started. A reply that was to go on is as it was.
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
        signal.removeEventListener("abort", abandon);
        abandon();
      }
      setReconnecting(replyId, true);
      if (open()) await pause(run, Math.max(wait, retryDelay(attempts++)));
      wait = 0;
    }
  };

  const setMemory = (change: Pick<ChatSettings, "remember" | "memories">) => {
    publish({ ...state(), settings: { ...state().settings, ...change } });
    records.saveSettings(change, ({ memories }) => { if (change.memories && change.memories === state().settings.memories) publish({ ...state(), settings: { ...state().settings, memories } }); });
  };

  /** Asks what to keep of the question, once for each. Nobody waits for it, and a failure keeps nothing. */
  const remember = async (id: string, replyId: string) => {
    const conversation = find(id);
    const reply = replyOf(id, replyId);
    const question = conversation?.messages.find((message) => message.id === reply?.parentId);
    if (!conversation || !reply || reply.compaction || conversation.temporary || !state().settings.remember || question?.role !== "user" || versionsOf(conversation, reply).length > 1) return;
    const text = ownWords(textOf(question));
    if (!text) return;
    const turn: Turn = { id: uuidv7(now()), model: reply.model, instructions: askMemory(state().settings.memories ?? []), messages: [{ ...question, parts: [{ type: "text", text }] }] };
    let answer = "";
    try {
      await answered(transport.start(turn, lifetime.signal));
      for await (const item of transport.follow(turn.id, 0, lifetime.signal)) {
        if (item === "alive") continue;
        const { event } = item;
        if (event.type === "snapshot") answer = textOf(event);
        else if (event.type === "text") answer += event.text;
        else if (event.type === "end" && event.state !== "done") return;
      }
    } catch {
      return;
    }
    const { remember: on, memories = [] } = state().settings;
    const next = withAnswer(memories, answer, (said): Memory => ({ id: newId(), text: said, createdAt: now(), from: question.id }));
    if (on && next !== memories && !lifetime.signal.aborted && find(id)) setMemory({ memories: next });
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
    const noted = options.device.setItem(stopKey + runId, "").catch(() => {});
    for (let attempts = 0; !lifetime.signal.aborted;) {
      if (open()) {
        try {
          // One too old to be known cannot be running.
          await answered(transport.cancel(runId)).catch((error) => { if (!(error instanceof ChatError && error.kind === "notFound")) throw error; });
          const place = placeOf(runId);
          const stored = place && await answered(recall(place.id, place.replyId));
          cancelling.delete(runId);
          await noted;
          void options.device.removeItem(stopKey + runId).catch(() => {});
          if (place && replyOf(place.id, place.replyId)?.run.id === runId) {
            finishReply(place.id, place.replyId, (reply) => ended(reply, stored, { type: "end", state: "stopped" }));
          }
          return;
        } catch {
          // Asked again below.
        }
      }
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

  /** Starts a run that writes a reply already in the conversation. */
  const run = (id: string, before: AssistantMessage, { resume, again }: { resume?: boolean; again?: Again } = {}) => {
    const begun = beginRun(before, { id: uuidv7(now()), startedAt: now() });
    updateReply(id, before.id, () => ({ ...begun, verification: before.verification?.state === "failed" ? before.verification : { state: "verifying" } }));
    const conversation = find(id)!;
    const path = activePath(conversation);
    const { temporary } = conversation;
    const { messages, compaction } = shortened(conversation, resume ? path : again?.messages ?? path.slice(0, -1));
    void follow(id, before.id, { before, turn: {
      id: begun.run.id, model: before.model, resume, instructions: instructionsFor(conversation),
      messages, summary: compaction && textOf(compaction), wish: again?.wish,
      search: (conversation.search && options.searches?.(before.model)) || undefined,
      thinking: options.thinking?.(before.model, conversation) || undefined,
      title: (conversation.messages.length === 2 && !conversation.renamed && !temporary) || undefined,
    } });
  };

  /** Has the earlier messages summarised when the chat gets long, so that the next question does not have to wait, or once a model refused it. */
  const makeRoom = (id: string, { id: replyId, model, error }: AssistantMessage) => {
    const conversation = find(id);
    const refused = error?.kind === "contextTooLong";
    if (!conversation || conversation.binnedUntil || activePath(conversation).at(-1)?.id !== replyId) return;
    let compaction = conversation.compactions?.find(({ status }) => status === "streaming");
    if (!compaction) {
      const parentId = nextToCover(conversation, options.contextLength?.(model), refused);
      if (!parentId) return;
      const path = activePath(conversation);
      const { messages, compaction: earlier } = shortened(conversation, path.slice(0, path.findIndex((message) => message.id === parentId) + 1));
      const before: AssistantMessage = {
        role: "assistant", compaction: true, id: newId(), parentId, createdAt: now(), model, status: "streaming", parts: [], responses: [],
        run: { id: uuidv7(now()), cursor: 0, at: now(), state: "open" },
      };
      compaction = beginRun(before, { id: before.run.id, startedAt: now() });
      change(id, (current) => ({ ...current, compactions: [...current.compactions ?? [], compaction!] }));
      void follow(id, compaction.id, { before: compaction, turn: {
        id: compaction.run.id, model, compaction: true, messages, summary: earlier && textOf(earlier), instructions: instructionsFor(conversation),
      } });
    }
    if (refused) waiting.set(compaction.id, replyId);
  };

  /** Asks again for the reply that waited for this compaction, unless the user went on meanwhile. */
  const goOn = (id: string, compaction: AssistantMessage) => {
    const reply = replyOf(id, waiting.get(compaction.id) ?? "");
    waiting.delete(compaction.id);
    if (!reply || !isUsable(compaction) || reply.error?.kind !== "contextTooLong" || activePath(find(id)!).at(-1)?.id !== reply.id || !free(id)) return;
    run(id, { ...reply, parts: [], responses: [] }, { again: wishes.get(reply.id) });
  };

  /** Asks for a reply to the message shown last. */
  const answer = (id: string, parentId: string, model: string, again?: Again) => {
    const reply: AssistantMessage = {
      role: "assistant", id: newId(), parentId, createdAt: now(), model, status: "streaming", parts: [], responses: [],
      run: { id: uuidv7(now()), cursor: 0, at: now(), state: "open" },
    };
    // Kept with the chat, so that it goes on in the same way later and on other devices.
    const level = options.thinking?.(model, find(id)!);
    if (level !== undefined && find(id)!.thinking?.[model] === undefined) change(id, (conversation) => ({ ...conversation, thinking: { ...conversation.thinking, [model]: level } }));
    change(id, (conversation) => ({ ...append(conversation, reply), updatedAt: now(), archived: undefined }));
    if (again) wishes.set(reply.id, again);
    run(id, reply, { again });
  };

  /** A reply, or a compaction. */
  const replyOf = (id: string, replyId: string) => {
    const conversation = find(id);
    return conversation?.messages.find((message): message is AssistantMessage => message.id === replyId && message.role === "assistant")
      ?? conversation?.compactions?.find((compaction) => compaction.id === replyId);
  };
  /** The one gate before a request: nothing leaves without a proven channel. */
  const open = () => state().channel.state === "verified";
  const streaming = (id: string) => Boolean(find(id)?.messages.some((message) => message.role === "assistant" && message.status === "streaming"));
  /** Whether a new run may start here. While one is still open, its stream is tried again instead. */
  const free = (id: string) => {
    if (find(id)?.binnedUntil) return false;
    if (streaming(id)) {
      reconnect();
      return false;
    }
    return open();
  };
  /** Shows a conversation. Leaving a temporary one, or one never written in, drops it. */
  const show = (conversations: readonly Conversation[], selectedId: string) => {
    for (const { id, temporary } of conversations) if (temporary && id !== selectedId) discard(id);
    publish({
      ...state(), selectedId,
      conversations: (conversations === state().conversations ? state().conversations : conversations)
        .filter(({ id, temporary, messages, body }) => id === selectedId || (!temporary && (body || messages.length))),
    });
    void read(selectedId);
    markRead(selectedId);
  };
  const markRead = (id: string) => {
    if (!find(id)?.unread) return;
    change(id, (conversation) => ({ ...conversation, unread: undefined }));
    save(id);
  };
  /** Opens a new chat in place of the open one. */
  const leave = () => {
    const next = empty();
    show([next, ...state().conversations], next.id);
  };
  /** Forgets chats here, and ends what goes on in them. */
  const drop = (ids: readonly string[]) => {
    ids.forEach(discard);
    const rest = state().conversations.filter(({ id }) => !ids.includes(id));
    const next = ids.includes(state().selectedId) ? empty() : undefined;
    publish({ ...state(), conversations: next ? [next, ...rest] : rest, selectedId: next?.id ?? state().selectedId });
  };
  const messageOf = (id: string, messageId: string) => find(id)?.messages.find((message) => message.id === messageId);

  return {
    state,

    /** Reads the saved chats. Call it once at the start, and again after it failed. */
    load,

    /** Checks the channel. Call it once at the start, and again after a failure. */
    verify,

    /** Reads the messages of these chats, as for a search or an export. */
    async readAll(ids: readonly string[] = state().conversations.filter(({ binnedUntil }) => !binnedUntil).map(({ id }) => id)) {
      for (let from = 0; from < ids.length; from += AT_ONCE) await read(...ids.slice(from, from + AT_ONCE));
    },

    /** Reads a chat as it is stored now, with what other devices changed. Returns how far, as `ChatStorage.readTo`. */
    async refresh(id: string): Promise<number> {
      const head = (await storage.heads()).find(({ chat }) => chat === id);
      await storage.records([id], () => Infinity);
      // Before the messages are taken over: whatever was deleted up to there is not among them.
      const readTo = await storage.readTo(id);
      if (head) await take([{ chat: id, head }]);
      await read(id);
      return readTo;
    },

    /** Reads what is written in the chats that were not opened yet, the newest first and a part at a time. Nothing of it stays here. */
    async readTexts(signal: AbortSignal, onRead: (texts: Map<string, Message[]>) => void) {
      const ids = state().conversations.filter(({ body, binnedUntil }) => body && !binnedUntil).sort((a, b) => b.updatedAt - a.updatedAt).map(({ id }) => id);
      for (let from = 0; from < ids.length && !signal.aborted; from += AT_ONCE) {
        const texts = await records.texts(ids.slice(from, from + AT_ONCE));
        if (!signal.aborted) onRead(texts);
      }
    },

    reconnect,

    /** Opens a new chat; the one already open when nothing is written in it. */
    create(kind: NewChat = {}) {
      const selected = find(state().selectedId);
      if (selected && !selected.messages.length && !selected.body && Boolean(selected.temporary) === Boolean(kind.temporary) && selected.project === kind.project) return;
      const conversation = empty(kind);
      show([conversation, ...state().conversations], conversation.id);
    },

    /** Adds a new chat without opening it, as opening it would end a temporary one. Without a message it does not stay. */
    add(): string {
      const conversation = empty();
      publish({ ...state(), conversations: [conversation, ...state().conversations] });
      return conversation.id;
    },

    /** Other conversations keep streaming. */
    select(id: string) {
      if (find(id)) show(state().conversations, id);
    },

    /** Its reply was read without opening the chat. */
    markRead,

    rename(id: string, title: string) {
      const name = title.trim();
      if (!name || !find(id)) return;
      change(id, (conversation) => ({ ...conversation, title: name, renamed: true }));
      save(id);
    },

    pin(id: string, pinned: boolean) {
      change(id, (conversation) => ({ ...conversation, pinned: pinned || undefined }));
      save(id);
    },

    /** Puts a chat into a project, or out of any. Its next reply knows what the project says. */
    setProject(id: string, project: string | undefined) {
      change(id, (conversation) => ({ ...conversation, project }));
      save(id);
    },

    /** Changes a project, or makes one without an id. Rejects when it could not be stored. */
    async saveProject({ files, ...draft }: ProjectDraft, id?: string): Promise<Project> {
      const added = new Map(files.flatMap((file) => file.text === undefined ? [] : [[file.id, file.text] as const]));
      const project = await records.saveProject({
        createdAt: now(), ...state().projects.find((project) => project.id === id), id: id ?? newId(), name: draft.name.trim(), instructions: draft.instructions.trim(),
        files: files.map(({ text: _, ...file }) => file),
      }, added);
      publish({ ...state(), projects: [...state().projects.filter((other) => other.id !== project.id), project] });
      return project;
    },

    /** Deletes a project for good, with its instructions and files. Its chats stay. */
    removeProject(id: string) {
      publish({ ...state(), projects: state().projects.filter((project) => project.id !== id) });
      records.remove(id);
    },

    /** Lets the models of the open chat search the web, or no longer. */
    setSearch(on: boolean) {
      change(state().selectedId, (conversation) => ({ ...conversation, search: on || undefined }));
      save(state().selectedId);
    },

    /** How long this model thinks in the open chat; empty for as usual. */
    setThinking(model: string, level: string) {
      change(state().selectedId, (conversation) => ({ ...conversation, thinking: { ...conversation.thinking, [model]: level } }));
      save(state().selectedId);
    },

    /** The projects with the texts of their files, for an export. Rejects when one cannot be read. */
    wholeProjects: (): Promise<WholeProject[]> => Promise.all(state().projects.map(async (project) => ({
      ...project, files: await Promise.all(project.files.map(async (file) => ({ ...file, text: await records.projectFile(project.id, file.id) }))),
    }))),

    /**
     * Stores chats from a file, a few at a time, and tells how many there are so
     * far. Ends when the signal says so or the service takes no more. Tells what
     * it could not take because of what is in it, and whether it saw the whole file.
     */
    async importChats(chats: readonly Conversation[], projects: readonly WholeProject[], signal: AbortSignal, onProgress: (imported: number) => void) {
      let imported = 0;
      let fresh: Conversation[] = [];
      const refused: { title: string; kind: ChatErrorKind }[] = [];
      let over = false;
      /** Not one by one, as each change draws the list again. A live update may have listed some already. */
      const list = () => {
        publish({ ...state(), conversations: [...state().conversations, ...fresh.filter(({ id }) => !find(id))] });
        fresh = [];
      };
      /** False when the service takes no more. */
      const tried = async (title: string, store: () => Promise<void>) => {
        try {
          await store();
        } catch (error) {
          if (error instanceof ChatError && ["tooLarge", "invalidRequest"].includes(error.kind)) refused.push({ title, kind: error.kind });
          else over = true;
        }
      };
      /** The projects here, by their ids in the file. */
      const places = new Map<string, string>();
      for (const { id, files, ...project } of projects) {
        if (over || signal.aborted) break;
        const same = state().projects.find((here) => here.id === id) ?? state().projects.find(({ name, instructions }) => name === project.name && instructions === project.instructions);
        await tried(project.name, async () => { places.set(id, (same ?? await this.saveProject({ ...project, files: files.map((file) => ({ ...file, id: newId() })) })).id); });
      }
      const waiting = [...chats];
      const lane = async () => {
        for (let next; !over && !signal.aborted && !lifetime.signal.aborted && (next = waiting.shift());) {
          const chat = { ...next, project: next.project && places.get(next.project) };
          await tried(chat.title, async () => {
            await records.add(chat);
            fresh.push({ ...chat, messages: [], body: "absent" });
            onProgress(imported += 1);
            if (fresh.length === LISTED) list();
          });
        }
      };
      await Promise.all(Array.from({ length: LANES }, lane));
      list();
      renewDates();
      return { imported, refused, whole: !over && !waiting.length };
    },

    /** Takes a chat out of the list, or puts it back. Nothing is deleted. */
    archive(id: string, archived: boolean) {
      const conversation = find(id);
      if (!conversation || conversation.temporary || Boolean(conversation.archived) === archived) return;
      change(id, (current) => ({ ...current, archived: archived || undefined, pinned: archived ? undefined : current.pinned }));
      if (archived && id === state().selectedId) leave();
      save(id);
    },

    /** Puts a chat into the bin. A reply being written goes on, so that nothing is missing when the chat is restored. Tells whether it went there. */
    async bin(id: string) {
      const conversation = find(id);
      if (!conversation || conversation.temporary || conversation.binnedUntil) return false;
      // The service tells the exact time.
      change(id, (current) => ({ ...current, binnedUntil: now() + BIN }));
      if (id === state().selectedId) leave();
      return records.bin(id);
    },

    /** Puts every chat into the bin, those this version cannot read included. */
    binAll() {
      publish({
        ...state(), history: { ...state().history, unreadable: 0 },
        conversations: state().conversations.map((conversation) => conversation.binnedUntil || conversation.temporary ? conversation : { ...conversation, binnedUntil: now() + BIN }),
      });
      leave();
      records.binAll();
    },

    /** Takes a chat out of the bin. `gone`: it was deleted for good meanwhile. */
    async restore(id: string) {
      const conversation = find(id);
      if (!conversation) return "gone";
      const { binnedUntil } = conversation;
      if (!binnedUntil) return "restored";
      change(id, (current) => ({ ...current, binnedUntil: undefined }));
      const result = await records.restore(id);
      if (result === "restored") save(id);
      else if (result === "gone") drop([id]);
      else change(id, (current) => ({ ...current, binnedUntil }));
      return result;
    },

    /** Deletes the chats in the bin for good. */
    emptyBin() {
      drop(state().conversations.filter(({ binnedUntil }) => binnedUntil).map(({ id }) => id));
      records.emptyBin();
    },

    /** Deletes a chat for good, from the bin or not. */
    remove(id: string) {
      if (!find(id)) return;
      drop([id]);
      records.remove(id);
    },

    /** Deletes every conversation, those this version cannot read included. Settings stay. */
    removeAll() {
      for (const { id } of state().conversations) discard(id);
      const next = empty();
      publish({ ...state(), conversations: [next], selectedId: next.id, history: { ...state().history, unreadable: 0 } });
      records.removeAll();
    },

    setInstructions(instructions: string) {
      const change = { instructions: instructions.trim() };
      publish({ ...state(), settings: { ...state().settings, ...change } });
      records.saveSettings(change);
    },

    /** Turns it on or off, or changes the list. Off, nothing is used or added, and the list stays. */
    setMemory,

    /** Deletes each chat for good so many days after its last message, or never. Rejects when it could not be set. */
    async setAutoDelete(days: number | undefined) {
      await records.autoDelete(days, now());
      publish({ ...state(), settings: { ...state().settings, autoDeleteDays: days } });
      // A message may have been sent meanwhile.
      renewDates();
    },

    /** Sends to a conversation, the selected one unless another is named. Returns whether it was accepted. */
    send(draft: Draft, model: string, to = state().selectedId): boolean {
      const conversation = find(to);
      const parts = draftParts(draft);
      if (!conversation || conversation.body || !parts.length || !free(conversation.id)) return false;
      const { id } = conversation;
      const message: UserMessage = {
        role: "user", id: draft.id ?? newId(), parentId: activePath(conversation).at(-1)?.id ?? null, createdAt: now(), parts,
      };
      change(id, (current) => append({ ...current, title: current.title || firstLine(message) }, message));
      answer(id, message.id, model);
      return true;
    },

    /** Stops a conversation's reply, else the selected one's, and keeps what arrived. */
    stop: (id = state().selectedId) => stop(id),

    /** Asks again, for another version of a reply. With a wish, the model reads the reply and what should be different. */
    retry(replyId: string, model: string, wish?: string) {
      const id = state().selectedId;
      const reply = replyOf(id, replyId);
      if (!reply?.parentId || messageOf(id, reply.parentId)?.erased || !free(id)) return;
      const path = activePath(find(id)!);
      const again = wish?.trim() && textOf(reply)
        ? { wish: wish.trim(), messages: path.slice(0, path.findIndex((message) => message.id === replyId) + 1) }
        // One that failed is asked for in the same way.
        : reply.status === "error" ? wishes.get(replyId) : undefined;
      answer(id, reply.parentId, model, again);
    },

    /** Goes on with a reply that ended early, in a run of its own. */
    resume(replyId: string) {
      const id = state().selectedId;
      const reply = replyOf(id, replyId);
      if (!reply || !(reply.truncated || reply.status === "interrupted") || activePath(find(id)!).at(-1)?.id !== replyId || !free(id)) return;
      const previous = followers.get(replyId);
      if (previous) close(previous);
      run(id, reply, { resume: true });
    },

    /** Sends another version of a message. Its attachments stay. */
    edit(messageId: string, text: string, model: string) {
      const id = state().selectedId;
      const original = messageOf(id, messageId);
      if (original?.role !== "user") return;
      const parts = draftParts({ text, attachments: attachmentsOf(original) });
      if (!parts.length || !free(id)) return;
      const message: UserMessage = { ...original, id: newId(), createdAt: now(), parts };
      change(id, (current) => append(current, message));
      answer(id, message.id, model);
    },

    /**
     * Deletes a message for good, with all that follow it if asked, in every
     * version. With nothing left the chat goes too. Rejects when it could not be done.
     */
    async erase(messageId: string, following: boolean) {
      const id = state().selectedId;
      const conversation = find(id);
      if (!conversation || !messageOf(id, messageId)) return;
      if (streaming(id)) throw new ChatError("busy", "A reply is being written.");
      const local = following ? withFollowing(conversation.messages, messageId).map((message) => message.id) : [messageId];
      const stored = conversation.temporary ? { ids: [], others: false } : await records.erase(id, messageId, following);
      const gone = new Set([...local, ...stored.ids]);
      // They hold what earlier messages said.
      for (const [replyId, { messages }] of wishes) if (messages.some((message) => gone.has(message.id))) wishes.delete(replyId);
      if (!stored.others && find(id)?.messages.every((message) => message.erased || gone.has(message.id))) {
        drop([id]);
        if (!conversation.temporary) records.remove(id);
        return;
      }
      for (const { id: compactionId, status, run } of find(id)?.compactions ?? []) {
        if (status !== "streaming") continue;
        const follower = followers.get(compactionId);
        if (follower) close(follower);
        // The service itself stops the one of a chat it stores.
        if (conversation.temporary) void cancel(run.id);
      }
      change(id, (current) => {
        const next = eraseFrom(current, gone);
        // An automatic title is made from how the chat began.
        const first = (messageId: string | null) => messageId === null || conversation.messages.some((message) => message.id === messageId && message.parentId === null);
        if (current.renamed || !conversation.messages.some((message) => gone.has(message.id) && first(message.parentId))) return next;
        const question = activePath(next).find((message) => message.role === "user" && !message.erased);
        return { ...next, title: question?.role === "user" ? firstLine(question) : NO_TITLE };
      });
      save(id);
    },

    /** Opens a new chat that starts with a copy of this one, as it is shown, up to a reply. */
    branch(replyId: string, title: string) {
      const id = state().selectedId;
      const conversation = find(id);
      const path = conversation ? activePath(conversation) : [];
      const at = path.findIndex((message) => message.id === replyId);
      if (!conversation || conversation.temporary || at < 0 || streaming(id)) return;
      let parentId: string | null = null;
      const copies = new Map<string, string>();
      const messages = path.slice(0, at + 1).filter(({ erased }) => !erased).map((message) => {
        // Images are kept by their id, and each chat has its own.
        const parts = message.parts.map((part) => part.type === "image" ? { ...part, id: newId() } : part);
        const copy = { ...message, id: newId(), parentId, parts };
        copies.set(message.id, (parentId = copy.id));
        return copy;
      });
      const compactions = (conversation.compactions ?? []).filter((compaction) => isUsable(compaction) && copies.has(compaction.parentId!))
        .map((compaction) => ({ ...compaction, id: newId(), parentId: copies.get(compaction.parentId!)! }));
      const next = { ...empty({ project: conversation.project }), title, messages, compactions, thinking: conversation.thinking };
      show([next, ...state().conversations], next.id);
      save(next.id);
      renewDates();
    },

    /** Shows the version `step` places after (or, negative, before) this one. */
    switchVersion(messageId: string, step: number) {
      const id = state().selectedId;
      const conversation = find(id);
      const message = messageOf(id, messageId);
      if (!conversation || !message || streaming(id)) return;
      const versions = versionsOf(conversation, message);
      const target = versions[versions.indexOf(message) + step];
      if (!target) return;
      change(id, (current) => choose(current, target));
      save(id);
    },

    /** Shows a message wherever it is among the versions. */
    async reveal(id: string, messageId: string) {
      await read(id);
      if (!messageOf(id, messageId) || streaming(id)) return;
      change(id, (conversation) => reveal(conversation, messageId));
      save(id);
    },

    /** Resolves when everything changed so far is saved. */
    saved: records.saved,

    /** Closes the streams. The runs go on, and `load` follows them again. */
    dispose() {
      lifetime.abort();
      check?.abort();
      for (const { abort, wake } of followers.values()) {
        abort.abort();
        wake();
      }
      followers.clear();
    },
  };
}

const NO_TITLE = "New chat";
/** So many chats are read at a time, for a search or an export of all. */
const AT_ONCE = 200;
/** So many imported chats come into the list at a time. */
const LISTED = 50;
/** Chats of a file that are stored at the same time: the service works on so many requests of a person. What the person does meanwhile takes its turn. */
const LANES = 3;

function draftParts({ text, attachments = [] }: Draft): MessagePart[] {
  const trimmed = text.trim();
  return trimmed ? [...attachments, { type: "text", text: trimmed }] : [...attachments];
}

function firstLine(message: UserMessage): string {
  const passages = passagesOf(textOf(message));
  const { text = "" } = passages.find(({ quote }) => !quote) ?? passages[0] ?? {};
  return cutTitle(text.trim().split("\n", 1)[0]!) || attachmentsOf(message)[0]?.name || NO_TITLE;
}
