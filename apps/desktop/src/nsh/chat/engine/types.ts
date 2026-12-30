// The conversation model and the seam between the engine and a network channel.

export interface TextPart {
  type: "text";
  text: string;
}

export interface ReasoningPart {
  type: "reasoning";
  text: string;
  /** How long the model has reasoned. */
  ms: number;
}

export interface ImagePart {
  type: "image";
  id: string;
  name: string;
  /** A `data:` URL: what the model receives and what the page shows. */
  dataUrl: string;
}

/** A document. Its text is read on this device, and only the text is sent. */
export interface FilePart {
  type: "file";
  id: string;
  name: string;
  mediaType: string;
  /** Bytes of the original file. */
  size: number;
  text: string;
}

export type Attachment = ImagePart | FilePart;

/**
 * One call of a tool, from its first argument to its result. The states are
 * those of a tool part in the AI SDK (Vercel, Apache-2.0). Nothing makes or
 * shows one yet: the shape is fixed now so that saved chats need no change.
 */
export type ToolPart = { type: "tool"; callId: string; name: string } & (
  | { state: "input-streaming"; input?: unknown }
  | { state: "input-available" | "approval-requested"; input: unknown }
  | { state: "approval-responded"; input: unknown; approved: boolean }
  | { state: "output-available"; input: unknown; output: unknown }
  | { state: "output-error"; input?: unknown; error: string }
  | { state: "output-denied"; input: unknown }
);

/** One piece of a message, in the order it was written. Code that reads parts skips the kinds it does not handle. */
export type MessagePart = TextPart | ReasoningPart | ToolPart | Attachment;

export interface ChatModel {
  id: string;
  name: string;
  description?: string;
  acceptsImages: boolean;
  /** Tokens that a chat and its reply may have together, when the catalog says so. */
  contextLength?: number;
  /** Tokens one reply may have, when the catalog says so. */
  maxOutput?: number;
}

/** What the model counted for one reply, in tokens. */
export interface Usage {
  input: number;
  output: number;
}

export type ChatErrorKind =
  /** The account's credit or plan allowance is used up: retrying cannot help. */
  | "quota"
  | "rateLimit"
  | "unauthorized"
  | "invalidRequest"
  /** The service does not offer this model, or not any more. */
  | "modelUnavailable"
  /** The chat has more tokens than the model reads. */
  | "contextTooLong"
  /** The channel could not prove the service's identity. Nothing was sent. */
  | "verification"
  /** The service could not be reached. */
  | "network"
  /** The stream was lost. What it carried may go on at the service. */
  | "interrupted"
  /** The service knows no run with this id. */
  | "runNotFound"
  | "service";

export class ChatError extends Error {
  readonly kind: ChatErrorKind;

  constructor(kind: ChatErrorKind, message: string) {
    super(message);
    this.name = "ChatError";
    this.kind = kind;
  }
}

/**
 * Whether the secure hardware behind the channel, or behind one reply, was
 * proven. Only `verified` lets anything be sent: there is no plaintext fallback.
 */
export interface Verification {
  /** `unreachable`: there was no answer to check, so nothing is proven or disproven. */
  state: "verifying" | "verified" | "failed" | "unreachable";
  /** Why it failed, in words for the user. */
  detail?: string;
}

/** What this device found out about one run. Without a verification nothing is proven, as when the run was stopped. */
export interface Proof {
  run: string;
  verification?: Verification;
}

interface MessageBase {
  id: string;
  /** The message this one follows; `null` for the first. Messages with one parent are versions of each other. */
  parentId: string | null;
  createdAt: number;
  parts: readonly MessagePart[];
}

export interface UserMessage extends MessageBase {
  role: "user";
}

/** `stopped` is the user's own choice; `interrupted` means that the service lost the run. */
export type ReplyStatus = "streaming" | "done" | "stopped" | "interrupted" | "error";

/** How much of a run a reply already holds. It is saved with the text it stands for. */
export interface RunProgress {
  id: string;
  /** The last event applied; 0 before the first. */
  cursor: number;
  /** When it arrived. */
  at: number;
  /** `cancelling`: the user stopped the reply, and the service has not confirmed it yet. */
  state: "open" | "cancelling" | "over";
}

export interface AssistantMessage extends MessageBase {
  role: "assistant";
  model: string;
  status: ReplyStatus;
  /** Why the text ends early: at the model's output limit, or by a content filter. */
  cut?: "length" | "filter";
  /** Unset when the service did not say. */
  usage?: Usage;
  error?: { kind: ChatErrorKind; message: string };
  /** One for each run that wrote a part of this reply, oldest first. */
  proofs: readonly Proof[];
  /** The run that writes this reply, or the last one that did. */
  run: RunProgress;
}

export type Message = UserMessage | AssistantMessage;

export interface Conversation {
  id: string;
  title: string;
  /** The user wrote the title, so no automatic one replaces it. */
  renamed?: boolean;
  pinned?: boolean;
  /** Kept in memory only, and gone once the user leaves it. */
  temporary?: boolean;
  /** A reply ended here while another conversation was open. */
  unread?: boolean;
  createdAt: number;
  /** When the last message was sent: what the list sorts and groups by. */
  updatedAt: number;
  /** Every version of every message, oldest first. `tree.ts` reads the path shown. */
  messages: readonly Message[];
  /** Why `messages` is empty: they are read once the chat is opened. */
  body?: "absent" | "failed";
  /** The version shown under each parent, by parent id (`""` for the first message). The newest when unset. */
  chosen: Readonly<Record<string, string>>;
}

export interface ChatSettings {
  /** What the user wants every reply to know or follow. */
  instructions: string;
}

export interface ChatState {
  conversations: readonly Conversation[];
  selectedId: string;
  /** The channel every message of this session is encrypted to. */
  channel: Verification;
  settings: ChatSettings;
  /** Replies whose stream is lost for now. Their runs go on at the service. */
  reconnecting: readonly string[];
  history: {
    state: "loading" | "ready" | "failed";
    /** Saved chats that this version cannot read. They are left as they are. */
    unreadable: number;
    /** The last change could not be saved. */
    unsaved?: boolean;
  };
}

/** One question to a model. The service answers it in a run of its own. */
export interface Turn {
  /** The run's id, a UUIDv7 made on this device. */
  id: string;
  model: string;
  messages: readonly Message[];
  instructions?: string;
  /** The last message is a reply that ended early: go on where it ends. */
  resume?: boolean;
  /** Also give the conversation a short title. */
  title?: boolean;
  /** Belongs to a temporary chat: the service keeps nothing once the run is over. */
  temporary?: boolean;
}

export type ReplyEvent =
  /** The reply so far. It replaces what the client has. */
  | { type: "snapshot"; parts: readonly (TextPart | ReasoningPart | ToolPart)[] }
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  /** What this device found when it checked the reply's signed receipt. */
  | { type: "verification"; verification: Verification }
  | { type: "title"; title: string }
  | { type: "usage"; usage: Usage }
  /** The model finished or stopped. A receipt or a title may still follow. */
  | { type: "finish"; cut?: "length" | "filter" }
  /** The last event of every run. `stopped` by the user, here or on another screen. */
  | { type: "end"; state: "done" | "stopped" | "interrupted" }
  | { type: "end"; state: "failed"; error: { kind: ChatErrorKind; message: string } };

export interface RunEvent {
  /** Counts up within a run. */
  cursor: number;
  event: ReplyEvent;
}

/**
 * One end-to-end encrypted channel to the chat service. The service owns the
 * runs: closing a stream, a page or the app stops none of them, only `cancel`
 * does.
 *
 * Methods throw `ChatError`. `network` and `interrupted` leave the outcome open,
 * so the engine asks again; every other kind is final.
 *
 * Everything that carries conversation content uses it, a generated title
 * included. No other chat module may open a connection, and none may log
 * content or report analytics.
 */
export interface ChatTransport {
  /** Proves the secure hardware before anything is encrypted to it. Throws when it cannot. */
  verify(signal: AbortSignal): Promise<void>;
  listModels(signal: AbortSignal): Promise<ChatModel[]>;
  /** Starts the turn's run. With an id the service already knows it does nothing. */
  start(turn: Turn, signal: AbortSignal): Promise<void>;
  /**
   * The run's events after this cursor, then new ones as they happen, up to its
   * `end`. When the service holds only the stored reply, a snapshot and an `end`.
   * `alive` passes on that the service wrote to say it is still there.
   */
  follow(runId: string, after: number, signal: AbortSignal): AsyncIterable<RunEvent | "alive">;
  /** Stops the run. One that is over stays as it is. */
  cancel(runId: string): Promise<void>;
}
