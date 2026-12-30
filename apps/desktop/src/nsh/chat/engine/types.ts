// The conversation model and the seam between the engine and a network channel.

export interface TextPart {
  type: "text";
  text: string;
}

export interface ReasoningPart {
  type: "reasoning";
  text: string;
  /** How long the model reasoned; unset while it still does. */
  ms?: number;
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
 * One piece of a message, in the order it was written. A tool's call, result or
 * approval becomes one more kind here: code that reads parts skips the kinds it
 * does not handle.
 */
export type MessagePart = TextPart | ReasoningPart | Attachment;

export interface ChatModel {
  id: string;
  name: string;
  description?: string;
  acceptsImages: boolean;
}

export type ChatErrorKind =
  /** The account's credit or plan allowance is used up: retrying cannot help. */
  | "quota"
  | "rateLimit"
  | "unauthorized"
  | "invalidRequest"
  /** The service does not offer this model, or not any more. */
  | "modelUnavailable"
  /** The channel could not prove the service's identity. Nothing was sent. */
  | "verification"
  /** The service could not be reached. */
  | "network"
  /** The reply stopped before the service finished it. */
  | "interrupted"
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

export type ReplyStatus = "streaming" | "done" | "stopped" | "error";

export interface AssistantMessage extends MessageBase {
  role: "assistant";
  model: string;
  status: ReplyStatus;
  /** The model reached its output limit, so the text ends early. */
  truncated?: boolean;
  error?: { kind: ChatErrorKind; message: string };
  verification?: Verification;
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
  createdAt: number;
  /** When the last message was sent: what the list sorts and groups by. */
  updatedAt: number;
  /** Every version of every message, oldest first. `tree.ts` reads the path shown. */
  messages: readonly Message[];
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
  history: {
    state: "loading" | "ready" | "failed";
    /** Saved chats that this version cannot read. They are left as they are. */
    unreadable: number;
    /** The last change could not be saved. */
    unsaved?: boolean;
  };
}

export interface CompletionRequest {
  model: string;
  messages: readonly Message[];
  instructions?: string;
  /** The last message is a reply that was cut off: go on where it ends. */
  resume?: boolean;
  /** `title` asks for a short name of the conversation instead of a reply. */
  purpose?: "title";
}

export type ReplyEvent =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "verification"; verification: Verification }
  | { type: "finish"; truncated: boolean };

/**
 * One end-to-end encrypted channel: the desktop Local API, a native verified
 * channel or the browser's. It throws `ChatError` and never sends a request
 * twice, because a failed one may still have run.
 *
 * Every request that carries conversation content uses it, helper requests such
 * as a generated title or summary included. No other chat module may open a
 * connection, and none may log content or report analytics.
 */
export interface ChatTransport {
  /** Proves the secure hardware before anything is encrypted to it. Throws when it cannot. */
  verify(signal: AbortSignal): Promise<void>;
  listModels(signal: AbortSignal): Promise<ChatModel[]>;
  /** Streams one reply. It ends normally only after a `finish` event. */
  reply(request: CompletionRequest, signal: AbortSignal): AsyncIterable<ReplyEvent>;
}
