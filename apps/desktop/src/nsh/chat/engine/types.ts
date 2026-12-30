// The conversation model and the seam between the engine and a network channel.

export interface ImageAttachment {
  id: string;
  name: string;
  /** A `data:` URL: what the model receives and what the page shows. */
  dataUrl: string;
}

export interface ChatModel {
  id: string;
  name: string;
  acceptsImages: boolean;
}

export type ChatErrorKind =
  /** The account's credit or plan allowance is used up: retrying cannot help. */
  | "quota"
  | "rateLimit"
  | "unauthorized"
  | "invalidRequest"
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
  state: "verifying" | "verified" | "failed";
  /** Why it failed, in words for the user. */
  detail?: string;
}

export interface UserMessage {
  role: "user";
  id: string;
  text: string;
  images: readonly ImageAttachment[];
}

export type ReplyStatus = "streaming" | "done" | "stopped" | "error";

export interface AssistantMessage {
  role: "assistant";
  id: string;
  model: string;
  text: string;
  reasoning: string;
  /** How long the model reasoned before its answer; unset while it still does. */
  reasoningMs?: number;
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
  messages: readonly Message[];
}

export interface ChatState {
  conversations: readonly Conversation[];
  selectedId: string;
  /** The channel every message of this session is encrypted to. */
  channel: Verification;
}

export interface CompletionRequest {
  model: string;
  messages: readonly Message[];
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
