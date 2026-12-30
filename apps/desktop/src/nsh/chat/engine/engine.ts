// Conversations and their streaming replies. No UI, storage or platform code.
import type { ChatStorage } from "./storage";
import { decodeConversation, decodeSettings, encodeConversation, encodeSettings } from "./stored";
import { activePath, append, attachmentsOf, choose, textOf, versionsOf } from "./tree";
import {
  ChatError, type AssistantMessage, type Attachment, type ChatState, type ChatTransport, type Conversation,
  type MessagePart, type ReplyEvent, type UserMessage,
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
  now?: () => number;
  newId?: () => string;
}

export interface Draft {
  text: string;
  attachments?: readonly Attachment[];
}

interface Run {
  abort: AbortController;
  replyId: string;
  /** Text and reasoning in the order they arrived, not applied yet. */
  pending: { type: "text" | "reasoning"; text: string }[];
  scheduled: boolean;
  reasoningStart?: number;
}

const SETTINGS = "settings";
const conversationKey = (id: string) => `conversation/${id}`;

export type ChatEngine = ReturnType<typeof createChatEngine>;

export function createChatEngine(options: EngineOptions) {
  const { transport, storage } = options;
  const now = options.now ?? Date.now;
  const newId = options.newId ?? (() => crypto.randomUUID());
  const empty = (temporary?: boolean): Conversation => ({
    id: newId(), title: "", temporary, createdAt: now(), updatedAt: now(), messages: [], chosen: {},
  });
  const runs = new Map<string, Run>();
  const lifetime = new AbortController();

  const first = empty();
  let state: ChatState = {
    conversations: [first], selectedId: first.id, channel: { state: "verifying" },
    settings: { instructions: "" }, history: { state: "loading", unreadable: 0 },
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
  const changeReply = (id: string, replyId: string, update: (reply: AssistantMessage) => AssistantMessage) =>
    change(id, (conversation) => ({
      ...conversation,
      messages: conversation.messages.map((message) =>
        message.id === replyId && message.role === "assistant" ? update(message) : message),
    }));

  // One write after another, so an older state never lands on a newer one.
  let writes = Promise.resolve();
  const write = (task: () => Promise<void>) => {
    writes = writes.then(task).then(
      () => { if (state.history.unsaved) publish({ ...state, history: { ...state.history, unsaved: undefined } }); },
      () => publish({ ...state, history: { ...state.history, unsaved: true } }),
    );
  };
  /** The only way a conversation reaches storage: a temporary or empty one never does. */
  const save = (id: string) => {
    const conversation = find(id);
    if (conversation && !conversation.temporary && conversation.messages.length) {
      write(() => storage.set(conversationKey(id), encodeConversation(conversation)));
    }
  };

  const load = async () => {
    publish({ ...state, history: { state: "loading", unreadable: 0 } });
    let entries: [string, string][];
    try {
      entries = await storage.entries();
    } catch {
      publish({ ...state, history: { state: "failed", unreadable: 0 } });
      return;
    }
    const saved: Conversation[] = [];
    let { settings } = state;
    let unreadable = 0;
    for (const [key, data] of entries) {
      try {
        if (key === SETTINGS) settings = decodeSettings(data);
        else saved.push(decodeConversation(data));
      } catch {
        unreadable += 1;
      }
    }
    // A chat started meanwhile stays.
    const known = new Set(state.conversations.map(({ id }) => id));
    publish({
      ...state, settings, history: { state: "ready", unreadable },
      conversations: [...state.conversations, ...saved.filter(({ id }) => !known.has(id))],
    });
  };

  const verify = async () => {
    check?.abort();
    const { signal } = (check = new AbortController());
    publish({ ...state, channel: { state: "verifying" } });
    try {
      await transport.verify(signal);
      if (!signal.aborted) publish({ ...state, channel: { state: "verified" } });
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ChatError && error.kind === "network") {
        publish({ ...state, channel: { state: "unreachable", detail: error.message } });
      } else fail(error instanceof ChatError ? error.message : "The secure hardware could not be verified.");
    }
  };
  const fail = (detail: string) => publish({ ...state, channel: { state: "failed", detail } });

  const flush = (id: string, run: Run, update: (reply: AssistantMessage) => AssistantMessage = (reply) => reply) => {
    const { pending } = run;
    run.pending = [];
    changeReply(id, run.replyId, (reply) => update({ ...reply, parts: pending.reduce(addText, reply.parts) }));
  };

  const apply = (id: string, run: Run, event: ReplyEvent) => {
    if (event.type === "verification") {
      flush(id, run, (reply) => ({ ...reply, verification: event.verification }));
      save(id);
      return;
    }
    if (event.type === "reasoning") run.reasoningStart ??= now();
    else if (run.reasoningStart !== undefined) {
      const ms = now() - run.reasoningStart;
      run.reasoningStart = undefined;
      flush(id, run, (reply) => ({ ...reply, parts: endReasoning(reply.parts, ms) }));
    }
    if (event.type === "finish") {
      // The composer is free again; a proof still being checked follows on its own.
      flush(id, run, (reply) => ({ ...reply, status: "done", truncated: event.truncated || undefined }));
      save(id);
      return;
    }
    run.pending.push(event);
    if (!options.schedule) flush(id, run);
    else if (!run.scheduled) {
      run.scheduled = true;
      options.schedule(() => {
        run.scheduled = false;
        if (run.pending.length) flush(id, run);
      });
    }
  };

  /** Streams into the reply, which is already part of the conversation. */
  const stream = async (id: string, replyId: string, model: string, resume?: boolean) => {
    const run: Run = { abort: new AbortController(), replyId, pending: [], scheduled: false };
    runs.set(id, run);
    save(id);
    const path = activePath(find(id)!);
    const { signal } = run.abort;
    try {
      const events = transport.reply({
        model, resume, instructions: state.settings.instructions || undefined,
        messages: resume ? path : path.slice(0, -1),
      }, signal);
      for await (const event of events) {
        if (signal.aborted) return;
        apply(id, run, event);
      }
      if (!signal.aborted && replyOf(id, replyId)?.status === "streaming") {
        throw new ChatError("interrupted", "The connection was lost before the reply finished.");
      }
    } catch (error) {
      if (signal.aborted) return;
      const { kind, message } = error instanceof ChatError ? error : new ChatError("service", "The service could not answer. Try again.");
      // A channel that lost its proof takes no more messages until it passes again.
      if (kind === "verification") fail(message);
      flush(id, run, (current) => current.status === "done"
        // The reply itself is complete; only its proof is missing.
        ? { ...current, verification: { state: "failed", detail: message } }
        : { ...current, status: "error", error: { kind, message }, verification: undefined });
      save(id);
    } finally {
      if (runs.get(id) === run) runs.delete(id);
    }
    if (!resume && replyOf(id, replyId)?.status === "done") void nameConversation(id, model);
  };

  /** Asks for a reply to the message shown last. */
  const answer = (id: string, parentId: string, model: string) => {
    const reply: AssistantMessage = { role: "assistant", id: newId(), parentId, createdAt: now(), model, parts: [], status: "streaming" };
    change(id, (conversation) => ({ ...append(conversation, reply), updatedAt: now() }));
    void stream(id, reply.id, model);
  };

  /** Replaces the first line that stands in as the title, once, after the first reply. */
  const nameConversation = async (id: string, model: string) => {
    const conversation = find(id);
    if (!conversation || conversation.temporary || conversation.renamed || !open()) return;
    const path = activePath(conversation);
    if (path.length !== 2 || conversation.messages.length !== 2) return;
    let title = "";
    try {
      for await (const event of transport.reply({ model, messages: path, purpose: "title" }, lifetime.signal)) {
        if (event.type === "text") title += event.text;
      }
    } catch {
      // The first line stays as the title.
      return;
    }
    title = cleanTitle(title);
    if (!title || !find(id) || find(id)!.renamed) return;
    change(id, (current) => ({ ...current, title }));
    save(id);
  };

  const replyOf = (id: string, replyId: string) => find(id)?.messages.find(
    (message): message is AssistantMessage => message.id === replyId && message.role === "assistant");
  /** The one gate before a request: nothing leaves without a proven channel. */
  const open = () => state.channel.state === "verified";
  const streaming = (id: string) => {
    const run = runs.get(id);
    return Boolean(run && replyOf(id, run.replyId)?.status === "streaming");
  };
  /** Ends a run so that nothing it still receives reaches the conversation. An unfinished reply has no proof to show. */
  const end = (id: string) => {
    const run = runs.get(id);
    if (!run) return;
    runs.delete(id);
    run.abort.abort();
    flush(id, run, (reply) => reply.status === "streaming" ? { ...reply, status: "stopped", verification: undefined }
      : reply.verification?.state === "verifying" ? { ...reply, verification: { state: "failed", detail: "The check did not finish." } } : reply);
    save(id);
  };
  /** Shows a conversation. Leaving a temporary one, or one never written in, drops it. */
  const show = (conversations: readonly Conversation[], selectedId: string) => {
    for (const { id, temporary } of conversations) if (temporary && id !== selectedId) end(id);
    publish({
      ...state, selectedId,
      conversations: (conversations === state.conversations ? state.conversations : conversations)
        .filter(({ id, temporary, messages }) => id === selectedId || (!temporary && messages.length)),
    });
  };
  const messageOf = (id: string, messageId: string) => find(id)?.messages.find((message) => message.id === messageId);

  return {
    state: () => state,

    /** Reads the saved chats. Call it once at the start, and again after it failed. */
    load,

    /** Checks the channel. Call it once at the start, and again after a failure. */
    verify,

    /** Opens a new chat; the one already open when nothing is written in it. */
    create(temporary = false) {
      const selected = find(state.selectedId);
      if (selected && !selected.messages.length && Boolean(selected.temporary) === temporary) return;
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
      end(id);
      const rest = state.conversations.filter((conversation) => conversation.id !== id);
      const next = id === state.selectedId ? empty() : undefined;
      publish({ ...state, conversations: next ? [next, ...rest] : rest, selectedId: next?.id ?? state.selectedId });
      write(() => storage.remove(conversationKey(id)));
    },

    /** Deletes every conversation, those this version cannot read included. Settings stay. */
    removeAll() {
      for (const { id } of state.conversations) end(id);
      const next = empty();
      publish({ ...state, conversations: [next], selectedId: next.id, history: { ...state.history, unreadable: 0 } });
      write(async () => {
        for (const [key] of await storage.entries()) if (key !== SETTINGS) await storage.remove(key);
      });
    },

    setInstructions(instructions: string) {
      const settings = { ...state.settings, instructions: instructions.trim() };
      publish({ ...state, settings });
      write(() => storage.set(SETTINGS, encodeSettings(settings)));
    },

    /** Sends to the selected conversation. Returns whether it was accepted. */
    send(draft: Draft, model: string): boolean {
      const conversation = find(state.selectedId);
      const parts = draftParts(draft);
      if (!open() || !conversation || streaming(conversation.id) || !parts.length) return false;
      const { id } = conversation;
      end(id);
      const message: UserMessage = {
        role: "user", id: newId(), parentId: activePath(find(id)!).at(-1)?.id ?? null, createdAt: now(), parts,
      };
      change(id, (current) => append({ ...current, title: current.title || firstLine(message) }, message));
      answer(id, message.id, model);
      return true;
    },

    /** Stops the selected conversation's reply and keeps what arrived. */
    stop() {
      if (streaming(state.selectedId)) end(state.selectedId);
    },

    /** Asks again, for another version of a reply. */
    retry(replyId: string, model: string) {
      const id = state.selectedId;
      const parentId = messageOf(id, replyId)?.parentId;
      if (!open() || !parentId || !replyOf(id, replyId)) return;
      end(id);
      answer(id, parentId, model);
    },

    /** Goes on with a reply that ended at the model's length limit. */
    resume(replyId: string) {
      const id = state.selectedId;
      const reply = replyOf(id, replyId);
      if (!open() || !reply?.truncated || activePath(find(id)!).at(-1)?.id !== replyId) return;
      end(id);
      changeReply(id, replyId, (current) => ({ ...current, status: "streaming", truncated: undefined, verification: undefined }));
      void stream(id, replyId, reply.model, true);
    },

    /** Sends another version of a message. Its attachments stay. */
    edit(messageId: string, text: string, model: string) {
      const id = state.selectedId;
      const original = messageOf(id, messageId);
      if (!open() || original?.role !== "user") return;
      const parts = draftParts({ text, attachments: attachmentsOf(original) });
      if (!parts.length) return;
      end(id);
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

    /** Resolves when everything changed so far is saved. */
    saved: () => writes,

    dispose() {
      lifetime.abort();
      check?.abort();
      for (const run of runs.values()) run.abort.abort();
      runs.clear();
    },
  };
}

function draftParts({ text, attachments = [] }: Draft): MessagePart[] {
  const trimmed = text.trim();
  return trimmed ? [...attachments, { type: "text", text: trimmed }] : [...attachments];
}

/** Adds to the last part when it is of the same kind, and starts a new one otherwise. */
function addText(parts: readonly MessagePart[], added: { type: "text" | "reasoning"; text: string }): readonly MessagePart[] {
  const last = parts.at(-1);
  if (last?.type !== added.type) return [...parts, { type: added.type, text: added.text }];
  return [...parts.slice(0, -1), { ...last, text: last.text + added.text }];
}

function endReasoning(parts: readonly MessagePart[], ms: number): readonly MessagePart[] {
  const at = parts.findLastIndex(({ type }) => type === "reasoning");
  return parts.map((part, index) => index === at && part.type === "reasoning" ? { ...part, ms: (part.ms ?? 0) + ms } : part);
}

/** By code points, so a cut never splits an emoji. */
const cut = (text: string) => [...text].slice(0, 60).join("");

function firstLine(message: UserMessage): string {
  return cut(textOf(message).split("\n", 1)[0]!) || attachmentsOf(message)[0]?.name || "New chat";
}

/** Models like to quote a title, end it with a period or mark it as a heading. */
function cleanTitle(text: string): string {
  const line = text.trim().split("\n", 1)[0]!;
  return cut(line.replace(/^[#\s"'“”‘’「《*]+|["'“”‘’」》*.。\s]+$/g, ""));
}
