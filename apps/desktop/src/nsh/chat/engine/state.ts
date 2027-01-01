// The one state of the chats here, and how it is read and changed.
import { changeReply } from "./reply";
import type { AssistantMessage, ChatState, Conversation } from "./types";

interface StateOptions {
  /** Called with each new state; states are never changed in place. */
  onChange: (state: ChatState) => void;
  now: () => number;
  newId: () => string;
}

/** What a new chat is besides an ordinary one. */
export type NewChat = Pick<Conversation, "temporary" | "project">;

export type Chats = ReturnType<typeof createState>;

/** Whether models may use the computer. Off unless it is known that the user did not turn it off, here or elsewhere. */
export const allowsComputer = ({ history, settings }: Pick<ChatState, "history" | "settings">) =>
  history.state === "ready" && Boolean(history.settingsHeard) && !history.settingsUnreadable && settings.computer !== false;

export function createState(options: StateOptions) {
  const { now, newId } = options;
  const empty = (kind: NewChat = {}): Conversation => ({
    id: newId(), title: "", ...kind, createdAt: now(), updatedAt: now(), messages: [], chosen: {},
  });
  const lifetime = new AbortController();

  const first = empty();
  let latest: ChatState = {
    conversations: [first], projects: [], selectedId: first.id, channel: { state: "verifying" },
    settings: { instructions: "" }, reconnecting: [], history: { state: "loading", unreadable: 0 },
  };
  const state = () => latest;

  const watchers = new Set<() => void>();
  const publish = (next: ChatState) => {
    latest = next;
    for (const look of watchers) look();
    if (!lifetime.signal.aborted) options.onChange(latest);
  };
  /** Its signal aborts for good with the first state in which this does not hold. */
  const whileTrue = (holds: () => boolean) => {
    const over = new AbortController();
    const look = () => { if (!holds()) over.abort(); };
    watchers.add(look);
    look();
    return { signal: over.signal, end: () => void watchers.delete(look) };
  };
  const find = (id: string) => state().conversations.find((conversation) => conversation.id === id);
  const change = (id: string, update: (conversation: Conversation) => Conversation) => publish({
    ...state(),
    conversations: state().conversations.map((conversation) => conversation.id === id ? update(conversation) : conversation),
  });
  const updateReply = (id: string, replyId: string, update: (reply: AssistantMessage) => AssistantMessage) =>
    change(id, (conversation) => changeReply(conversation, replyId, update));
  /** A reply, or a compaction. */
  const replyOf = (id: string, replyId: string) => {
    const conversation = find(id);
    return conversation?.messages.find((message): message is AssistantMessage => message.id === replyId && message.role === "assistant")
      ?? conversation?.compactions?.find((compaction) => compaction.id === replyId);
  };
  /** The one gate before a request: nothing leaves without a proven channel. */
  const open = () => state().channel.state === "verified";
  const streaming = (id: string) => Boolean(find(id)?.messages.some((message) => message.role === "assistant" && message.status === "streaming"));
  const messageOf = (id: string, messageId: string) => find(id)?.messages.find((message) => message.id === messageId);

  return { lifetime, state, publish, whileTrue, find, change, updateReply, replyOf, messageOf, open, streaming, empty };
}
