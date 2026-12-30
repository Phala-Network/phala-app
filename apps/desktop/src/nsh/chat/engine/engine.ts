// Conversations and their streaming replies. No UI, storage or platform code.
import {
  ChatError, type AssistantMessage, type ChatState, type ChatTransport, type Conversation, type ImageAttachment,
  type Message, type ReplyEvent, type UserMessage,
} from "./types";

export interface EngineOptions {
  transport: ChatTransport;
  /** Called with each new state; states are never changed in place. */
  onChange: (state: ChatState) => void;
  /**
   * Runs the callback later to apply the text that arrived meanwhile, so a fast
   * stream renders once per frame. Without it every event applies at once.
   */
  schedule?: (apply: () => void) => void;
  now?: () => number;
  initial?: readonly Conversation[];
}

export interface Draft {
  text: string;
  images?: readonly ImageAttachment[];
}

interface Run {
  abort: AbortController;
  replyId: string;
  pending: { text: string; reasoning: string };
  scheduled: boolean;
  reasoningStart?: number;
}

export type ChatEngine = ReturnType<typeof createChatEngine>;

export function createChatEngine(options: EngineOptions) {
  const now = options.now ?? Date.now;
  let ids = 0;
  const nextId = (kind: string) => `${kind}-${(ids += 1)}`;
  const empty = (): Conversation => ({ id: nextId("conversation"), title: "", messages: [] });
  const runs = new Map<string, Run>();

  const conversations = options.initial?.length ? options.initial : [empty()];
  let state: ChatState = { conversations, selectedId: conversations[0]!.id, channel: { state: "verifying" } };
  let check: AbortController | undefined;

  const publish = (next: ChatState) => {
    state = next;
    options.onChange(state);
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

  const verify = async () => {
    check?.abort();
    const { signal } = (check = new AbortController());
    publish({ ...state, channel: { state: "verifying" } });
    try {
      await options.transport.verify(signal);
      if (!signal.aborted) publish({ ...state, channel: { state: "verified" } });
    } catch (error) {
      if (!signal.aborted) fail(error instanceof ChatError ? error.message : "The secure hardware could not be verified.");
    }
  };
  const fail = (detail: string) => publish({ ...state, channel: { state: "failed", detail } });

  const flush = (id: string, run: Run, update: (reply: AssistantMessage) => AssistantMessage = (reply) => reply) => {
    const { text, reasoning } = run.pending;
    run.pending = { text: "", reasoning: "" };
    changeReply(id, run.replyId, (reply) => update({
      ...reply, text: reply.text + text, reasoning: reply.reasoning + reasoning,
    }));
  };

  const apply = (id: string, run: Run, event: ReplyEvent) => {
    if (event.type === "verification") {
      flush(id, run, (reply) => ({ ...reply, verification: event.verification }));
      return;
    }
    const answered = event.type !== "reasoning";
    if (event.type === "reasoning") run.reasoningStart ??= now();
    if (answered && run.reasoningStart !== undefined) {
      const reasoningMs = now() - run.reasoningStart;
      run.reasoningStart = undefined;
      flush(id, run, (reply) => ({ ...reply, reasoningMs: (reply.reasoningMs ?? 0) + reasoningMs }));
    }
    if (event.type === "finish") {
      // The composer is free again; a proof still being checked follows on its own.
      flush(id, run, (reply) => ({ ...reply, status: "done", truncated: event.truncated || undefined }));
      return;
    }
    run.pending[event.type] += event.text;
    if (!options.schedule) flush(id, run);
    else if (!run.scheduled) {
      run.scheduled = true;
      options.schedule(() => {
        run.scheduled = false;
        if (run.pending.text || run.pending.reasoning) flush(id, run);
      });
    }
  };

  const start = async (id: string, history: readonly Message[], model: string) => {
    const reply: AssistantMessage = { role: "assistant", id: nextId("reply"), model, text: "", reasoning: "", status: "streaming" };
    const run: Run = { abort: new AbortController(), replyId: reply.id, pending: { text: "", reasoning: "" }, scheduled: false };
    runs.set(id, run);
    change(id, (conversation) => ({
      ...conversation, title: titleOf(history), messages: [...history, reply],
    }));
    const { signal } = run.abort;
    try {
      for await (const event of options.transport.reply({ model, messages: history }, signal)) {
        if (signal.aborted) return;
        apply(id, run, event);
      }
      if (!signal.aborted && replyOf(id, reply.id)?.status === "streaming") {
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
    } finally {
      if (runs.get(id) === run) runs.delete(id);
    }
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
  };

  return {
    state: () => state,

    /** Checks the channel. Call it once at the start, and again after a failure. */
    verify,

    create(): string {
      const unused = state.conversations.find((conversation) => !conversation.messages.length);
      const conversation = unused ?? empty();
      publish({
        ...state,
        conversations: unused ? state.conversations : [conversation, ...state.conversations],
        selectedId: conversation.id,
      });
      return conversation.id;
    },

    /** Other conversations keep streaming. */
    select(id: string) {
      if (find(id)) publish({ ...state, selectedId: id });
    },

    remove(id: string) {
      end(id);
      const rest = state.conversations.filter((conversation) => conversation.id !== id);
      const remaining = rest.length ? rest : [empty()];
      publish({
        ...state,
        conversations: remaining,
        selectedId: remaining.some((conversation) => conversation.id === state.selectedId) ? state.selectedId : remaining[0]!.id,
      });
    },

    /** Sends to the selected conversation. Returns whether it was accepted. */
    send(draft: Draft, model: string): boolean {
      const conversation = find(state.selectedId);
      const text = draft.text.trim();
      const images = draft.images ?? [];
      if (!open() || !conversation || streaming(conversation.id) || (!text && !images.length)) return false;
      end(conversation.id);
      const message: UserMessage = { role: "user", id: nextId("message"), text, images };
      void start(conversation.id, [...find(conversation.id)!.messages, message], model);
      return true;
    },

    /** Stops the selected conversation's reply and keeps what arrived. */
    stop() {
      if (streaming(state.selectedId)) end(state.selectedId);
    },

    /** Asks again for a reply; it and everything after it are replaced. */
    retry(replyId: string, model: string) {
      const id = state.selectedId;
      if (!open() || !find(id)?.messages.some((message) => message.id === replyId && message.role === "assistant")) return;
      end(id);
      const { messages } = find(id)!;
      void start(id, messages.slice(0, messages.findIndex((message) => message.id === replyId)), model);
    },

    /** Changes a sent message and asks again; everything after it is replaced. */
    edit(messageId: string, text: string, model: string) {
      const id = state.selectedId;
      const original = find(id)?.messages.find((message) => message.id === messageId);
      if (!open() || original?.role !== "user" || (!text.trim() && !original.images.length)) return;
      end(id);
      const { messages } = find(id)!;
      const before = messages.slice(0, messages.findIndex((message) => message.id === messageId));
      void start(id, [...before, { ...original, id: nextId("message"), text: text.trim() }], model);
    },

    dispose() {
      check?.abort();
      for (const run of runs.values()) run.abort.abort();
      runs.clear();
    },
  };
}

function titleOf(messages: readonly Message[]): string {
  const first = messages.find((message) => message.role === "user");
  if (first?.role !== "user") return "";
  const line = first.text.split("\n", 1)[0]!.trim();
  // By code points, so a cut never splits an emoji.
  return [...line].slice(0, 60).join("") || "Image";
}
