// Conversations and the runs that answer in them. No UI, storage or platform code.
import { uuidv7 } from "./ids";
import { createRecords } from "./records";
import { applyEvent, changeReply, cutTitle, endReply, type ReceivedEvent, withProof } from "./reply";
import type { ChatStorage } from "./storage";
import { activePath, append, attachmentsOf, choose, reveal, textOf, versionsOf } from "./tree";
import {
  ChatError, type AssistantMessage, type Attachment, type ChatState, type ChatTransport, type Conversation,
  type MessagePart, type ReplyStatus, type RunEvent, type RunProgress, type Turn, type UserMessage,
} from "./types";

export interface EngineOptions {
  transport: ChatTransport;
  storage: ChatStorage;
  /** Called with each new state; states are never changed in place. */
  onChange: (state: ChatState) => void;
  /**
   * Runs the callback later to apply the text that arrived meanwhile, so a fast
   * stream renders once per frame. Without it every event applies at once.
   */
  schedule?: (apply: () => void) => void;
  /** The pause before a lost stream is opened again, after this many attempts in a row. */
  retryDelay?: (attempts: number) => number;
  /** How long the service may say nothing at all before its stream counts as lost. */
  silence?: number;
  now?: () => number;
  newId?: () => string;
}

export interface Draft {
  text: string;
  attachments?: readonly Attachment[];
}

/** A run whose events this engine reads. Closing it stops nothing at the service. */
interface Follower {
  abort: AbortController;
  conversationId: string;
  replyId: string;
  /** The last event received, applied or not. */
  cursor: number;
  /** Events in the order they arrived, not applied yet. */
  pending: ReceivedEvent[];
  scheduled: boolean;
  savedAt: number;
  /** Ends the pause before the next attempt. */
  wake: () => void;
}

/** The service writes at least every 15 seconds: this is three times in a row that nothing came. */
const SILENCE = 45_000;
/** A long reply is saved this often while it arrives, in milliseconds. */
const SAVE_EVERY = 3000;
export type ChatEngine = ReturnType<typeof createChatEngine>;

export function createChatEngine(options: EngineOptions) {
  const { transport, storage } = options;
  const now = options.now ?? Date.now;
  const newId = options.newId ?? (() => crypto.randomUUID());
  const empty = (temporary?: boolean): Conversation => ({
    id: newId(), title: "", temporary, createdAt: now(), updatedAt: now(), messages: [], chosen: {},
  });
  const retryDelay = options.retryDelay ?? ((attempts: number) => Math.min(10_000, 1000 * 2 ** attempts));
  /** Fails like a lost connection when no answer comes. A connection can die without a word, as after sleep. */
  const answered = <T>(task: Promise<T>) => new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ChatError("network", "The service did not answer.")), options.silence ?? SILENCE);
    task.then(resolve, reject).finally(() => clearTimeout(timer));
  });
  /** By reply. */
  const followers = new Map<string, Follower>();
  const cancelling = new Set<string>();
  const lifetime = new AbortController();
  /** Chats whose messages are being read. */
  const reading = new Map<string, Promise<void>>();

  const first = empty();
  let state: ChatState = {
    conversations: [first], selectedId: first.id, channel: { state: "verifying" },
    settings: { instructions: "" }, reconnecting: [], history: { state: "loading", unreadable: 0 },
  };
  let check: AbortController | undefined;

  const publish = (next: ChatState) => {
    state = next;
    if (!lifetime.signal.aborted) options.onChange(state);
  };
  const find = (id: string) => state.conversations.find((conversation) => conversation.id === id);
  const change = (id: string, update: (conversation: Conversation) => Conversation) => publish({
    ...state,
    conversations: state.conversations.map((conversation) => conversation.id === id ? update(conversation) : conversation),
  });
  const updateReply = (id: string, replyId: string, update: (reply: AssistantMessage) => AssistantMessage) =>
    change(id, (conversation) => changeReply(conversation, replyId, update));

  const records = createRecords({
    storage, find, update: change,
    onUnsaved: (unsaved) => {
      if (Boolean(state.history.unsaved) !== unsaved) publish({ ...state, history: { ...state.history, unsaved: unsaved || undefined } });
    },
  });
  const { save } = records;

  const load = async () => {
    publish({ ...state, history: { ...state.history, state: "loading", unreadable: 0 } });
    try {
      const { conversations, unfinished, settings, unreadable } = await records.load();
      // A chat started meanwhile stays.
      const known = new Set(state.conversations.map(({ id }) => id));
      publish({
        ...state, settings: settings ?? state.settings, history: { ...state.history, state: "ready", unreadable },
        conversations: [...state.conversations, ...conversations.filter(({ id }) => !known.has(id))],
      });
      await Promise.all(unfinished.map(read));
    } catch {
      publish({ ...state, history: { ...state.history, state: "failed", unreadable: 0 } });
    }
  };

  /** Reads a chat's messages, once, and goes on with the runs they still wait for. */
  const read = (id: string): Promise<void> => {
    if (!find(id)?.body) return Promise.resolve();
    const task = reading.get(id) ?? records.messages(id).then((messages) => {
      change(id, (conversation) => ({ ...conversation, messages, body: undefined }));
      for (const message of messages) {
        if (message.role !== "assistant") continue;
        if (message.run.state === "cancelling") void cancel(id, message.id, message.run.id);
        else if (message.run.state === "open") void follow(id, message.id);
      }
    }, () => change(id, (conversation) => ({ ...conversation, body: "failed" }))).finally(() => reading.delete(id));
    reading.set(id, task);
    return task;
  };

  const verify = async () => {
    check?.abort();
    const { signal } = (check = new AbortController());
    publish({ ...state, channel: { state: "verifying" } });
    try {
      await transport.verify(signal);
      if (signal.aborted) return;
      publish({ ...state, channel: { state: "verified" } });
      reconnect();
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ChatError && error.kind === "network") {
        publish({ ...state, channel: { state: "unreachable", detail: error.message } });
      } else fail(error instanceof ChatError ? error.message : "The secure hardware could not be verified.");
    }
  };
  const fail = (detail: string) => publish({ ...state, channel: { state: "failed", detail } });

  const setReconnecting = (replyId: string, value: boolean) => {
    if (state.reconnecting.includes(replyId) === value) return;
    publish({ ...state, reconnecting: value ? [...state.reconnecting, replyId] : state.reconnecting.filter((id) => id !== replyId) });
  };

  /** Applies what has arrived. */
  const flush = (run: Follower, update: (reply: AssistantMessage) => AssistantMessage = (reply) => reply) => {
    const { conversationId, replyId, pending } = run;
    run.pending = [];
    const before = replyOf(conversationId, replyId)?.status;
    change(conversationId, (conversation) =>
      changeReply(pending.reduce((current, item) => applyEvent(current, replyId, item), conversation), replyId, update));
    const ended = before === "streaming" && replyOf(conversationId, replyId)?.status !== "streaming";
    if (ended || now() - run.savedAt >= SAVE_EVERY) {
      run.savedAt = now();
      save(conversationId);
    }
  };

  const receive = (run: Follower, item: RunEvent) => {
    if (item.cursor <= run.cursor) return;
    run.cursor = item.cursor;
    run.pending.push({ ...item, at: now() });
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

  /** The run is over. A reply that ends while another conversation is open leaves a mark. */
  const settle = (run: Follower, end?: (reply: AssistantMessage) => AssistantMessage) => {
    const { conversationId, replyId } = run;
    flush(run, end);
    close(run);
    if (conversationId !== state.selectedId && replyOf(conversationId, replyId)?.status !== "stopped") {
      change(conversationId, (conversation) => ({ ...conversation, unread: true }));
    }
    save(conversationId);
  };

  const pause = (run: Follower, ms?: number) => new Promise<void>((resolve) => {
    const timer = ms === undefined ? undefined : setTimeout(resolve, ms);
    run.wake = () => {
      clearTimeout(timer);
      resolve();
    };
  });

  /**
   * Reads a reply's run to its end, however often the stream is lost. `turn`
   * starts the run first. When it is unknown whether it started, the run is
   * looked for before the same id is started again, so there is never a second.
   */
  const follow = async (id: string, replyId: string, turn?: Turn) => {
    const progress = replyOf(id, replyId)?.run;
    if (progress?.state !== "open" || followers.has(replyId)) return;
    const run: Follower = {
      abort: new AbortController(), conversationId: id, replyId, cursor: progress.cursor, pending: [], scheduled: false, savedAt: now(), wake: () => {},
    };
    followers.set(replyId, run);
    const { signal } = run.abort;
    /** Set until the service has confirmed the start. */
    let unconfirmed = turn;
    let start = Boolean(turn);
    let attempts = 0;
    while (!signal.aborted) {
      if (!open()) {
        await pause(run);
        continue;
      }
      // Closes this attempt's connection, whichever way it ends.
      const attempt = new AbortController();
      const abandon = () => attempt.abort();
      signal.addEventListener("abort", abandon);
      try {
        if (start && unconfirmed) {
          start = false;
          await answered(transport.start(unconfirmed, attempt.signal));
          unconfirmed = undefined;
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
          receive(run, item);
          if (item.event.type === "end") return settle(run);
        }
      } catch (error) {
        if (signal.aborted) return;
        const { kind, message } = error instanceof ChatError ? error : new ChatError("service", "The service could not answer. Try again.");
        // A channel that lost its proof takes no more messages until it passes again.
        if (kind === "verification") fail(message);
        // A finished reply stays finished, whatever becomes of its receipt.
        const giveUp = (status: Exclude<ReplyStatus, "streaming">, failure?: AssistantMessage["error"]) => settle(run, (reply) =>
          reply.status === "streaming" ? endReply({ ...reply, error: failure }, status) : endReply(reply, reply.status));
        if (kind === "runNotFound" && unconfirmed) start = true;
        else if (kind === "runNotFound") return giveUp("interrupted");
        else if (kind !== "network" && kind !== "interrupted" && (kind !== "verification" || unconfirmed)) return giveUp("error", { kind, message });
      } finally {
        signal.removeEventListener("abort", abandon);
        abandon();
      }
      setReconnecting(replyId, true);
      if (open()) await pause(run, retryDelay(attempts++));
    }
  };

  /** Tries lost streams again now, as when the connection is back. */
  const reconnect = () => {
    for (const run of followers.values()) run.wake();
  };

  /** Asks the service to end a run until it confirms. The reply may be gone by then. */
  const cancel = async (id: string, replyId: string, runId: string) => {
    if (cancelling.has(runId)) return;
    cancelling.add(runId);
    for (let attempts = 0; !lifetime.signal.aborted; attempts += 1) {
      try {
        await answered(transport.cancel(runId));
      } catch (error) {
        if (error instanceof ChatError && (error.kind === "network" || error.kind === "interrupted")) {
          await new Promise((resolve) => setTimeout(resolve, retryDelay(attempts)));
          continue;
        }
        // Any other answer is final: there is nothing left to stop.
      }
      cancelling.delete(runId);
      if (replyOf(id, replyId)?.run.id !== runId) return;
      updateReply(id, replyId, (reply) => ({ ...reply, run: { ...reply.run, state: "over" } }));
      save(id);
      return;
    }
  };

  /** Stops the replies being written, here and at the service. Their text stays; an unfinished reply has no proof to show. */
  const stop = (id: string) => {
    for (const message of find(id)?.messages ?? []) {
      if (message.role !== "assistant" || message.status !== "streaming") continue;
      const run = followers.get(message.id);
      if (run) close(run);
      updateReply(id, message.id, (reply) => withProof({ ...reply, status: "stopped", run: { ...reply.run, state: "cancelling" } }));
      save(id);
      void cancel(id, message.id, message.run.id);
    }
  };
  /** Ends all that goes on in a conversation about to be dropped. */
  const discard = (id: string) => {
    stop(id);
    for (const run of followers.values()) if (run.conversationId === id) close(run);
  };

  const newRun = (): RunProgress => ({ id: uuidv7(now()), cursor: 0, at: now(), state: "open" });
  /** Starts a run for a reply that is already part of the conversation. */
  const run = (id: string, replyId: string, model: string, resume?: boolean) => {
    const conversation = find(id)!;
    const path = activePath(conversation);
    const progress = replyOf(id, replyId)!.run;
    save(id);
    void follow(id, replyId, {
      id: progress.id, model, resume, instructions: state.settings.instructions || undefined,
      messages: resume ? path : path.slice(0, -1),
      title: (conversation.messages.length === 2 && !conversation.renamed && !conversation.temporary) || undefined,
      temporary: conversation.temporary,
    });
  };

  /** Asks for a reply to the message shown last. */
  const answer = (id: string, parentId: string, model: string) => {
    const reply = withProof({
      role: "assistant", id: newId(), parentId, createdAt: now(), model, parts: [], status: "streaming", proofs: [], run: newRun(),
    }, { state: "verifying" });
    change(id, (conversation) => ({ ...append(conversation, reply), updatedAt: now() }));
    run(id, reply.id, model);
  };

  const replyOf = (id: string, replyId: string) => find(id)?.messages.find(
    (message): message is AssistantMessage => message.id === replyId && message.role === "assistant");
  /** The one gate before a request: nothing leaves without a proven channel. */
  const open = () => state.channel.state === "verified";
  const streaming = (id: string) => Boolean(find(id)?.messages.some((message) => message.role === "assistant" && message.status === "streaming"));
  /** Whether a new run may start here. While one is still open, its stream is tried again instead. */
  const free = (id: string) => {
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
      ...state, selectedId,
      conversations: (conversations === state.conversations ? state.conversations : conversations)
        .filter(({ id, temporary, messages, body }) => id === selectedId || (!temporary && (body || messages.length))),
    });
    void read(selectedId);
    if (!find(selectedId)?.unread) return;
    change(selectedId, (conversation) => ({ ...conversation, unread: undefined }));
    save(selectedId);
  };
  const messageOf = (id: string, messageId: string) => find(id)?.messages.find((message) => message.id === messageId);

  return {
    state: () => state,

    /** Reads the saved chats. Call it once at the start, and again after it failed. */
    load,

    /** Checks the channel. Call it once at the start, and again after a failure. */
    verify,

    /** Reads the messages of these chats, as for a search or an export. */
    async readAll(ids: readonly string[] = state.conversations.map(({ id }) => id)) {
      await Promise.all(ids.map(read));
    },

    reconnect,

    /** Opens a new chat; the one already open when nothing is written in it. */
    create(temporary = false) {
      const selected = find(state.selectedId);
      if (selected && !selected.messages.length && !selected.body && Boolean(selected.temporary) === temporary) return;
      const conversation = empty(temporary || undefined);
      show([conversation, ...state.conversations], conversation.id);
    },

    /** Other conversations keep streaming. */
    select(id: string) {
      if (find(id)) show(state.conversations, id);
    },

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

    remove(id: string) {
      if (!find(id)) return;
      discard(id);
      const rest = state.conversations.filter((conversation) => conversation.id !== id);
      const next = id === state.selectedId ? empty() : undefined;
      publish({ ...state, conversations: next ? [next, ...rest] : rest, selectedId: next?.id ?? state.selectedId });
      records.remove(id);
    },

    /** Deletes every conversation, those this version cannot read included. Settings stay. */
    removeAll() {
      for (const { id } of state.conversations) discard(id);
      const next = empty();
      publish({ ...state, conversations: [next], selectedId: next.id, history: { ...state.history, unreadable: 0 } });
      records.removeAll();
    },

    setInstructions(instructions: string) {
      const settings = { ...state.settings, instructions: instructions.trim() };
      publish({ ...state, settings });
      records.saveSettings(settings);
    },

    /** Sends to the selected conversation. Returns whether it was accepted. */
    send(draft: Draft, model: string): boolean {
      const conversation = find(state.selectedId);
      const parts = draftParts(draft);
      if (!conversation || conversation.body || !parts.length || !free(conversation.id)) return false;
      const { id } = conversation;
      const message: UserMessage = {
        role: "user", id: newId(), parentId: activePath(conversation).at(-1)?.id ?? null, createdAt: now(), parts,
      };
      change(id, (current) => append({ ...current, title: current.title || firstLine(message) }, message));
      answer(id, message.id, model);
      return true;
    },

    /** Stops the selected conversation's reply and keeps what arrived. */
    stop: () => stop(state.selectedId),

    /** Asks again, for another version of a reply. */
    retry(replyId: string, model: string) {
      const id = state.selectedId;
      const parentId = messageOf(id, replyId)?.parentId;
      if (!parentId || !replyOf(id, replyId) || !free(id)) return;
      answer(id, parentId, model);
    },

    /** Goes on with a reply that ended early, in a run of its own. */
    resume(replyId: string) {
      const id = state.selectedId;
      const reply = replyOf(id, replyId);
      if (!reply || !(reply.cut === "length" || reply.status === "interrupted") || activePath(find(id)!).at(-1)?.id !== replyId || !free(id)) return;
      const previous = followers.get(replyId);
      if (previous) close(previous);
      const next = newRun();
      updateReply(id, replyId, (current) => withProof({ ...current, status: "streaming", cut: undefined, run: next }, { state: "verifying" }));
      run(id, replyId, reply.model, true);
    },

    /** Sends another version of a message. Its attachments stay. */
    edit(messageId: string, text: string, model: string) {
      const id = state.selectedId;
      const original = messageOf(id, messageId);
      if (original?.role !== "user") return;
      const parts = draftParts({ text, attachments: attachmentsOf(original) });
      if (!parts.length || !free(id)) return;
      const message: UserMessage = { ...original, id: newId(), createdAt: now(), parts };
      change(id, (current) => append(current, message));
      answer(id, message.id, model);
    },

    /** Shows the version `step` places after (or, negative, before) this one. */
    switchVersion(messageId: string, step: number) {
      const id = state.selectedId;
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
    reveal(id: string, messageId: string) {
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

function draftParts({ text, attachments = [] }: Draft): MessagePart[] {
  const trimmed = text.trim();
  return trimmed ? [...attachments, { type: "text", text: trimmed }] : [...attachments];
}

function firstLine(message: UserMessage): string {
  return cutTitle(textOf(message).split("\n", 1)[0]!) || attachmentsOf(message)[0]?.name || "New chat";
}
