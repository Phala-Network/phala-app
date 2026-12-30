import { sseData } from "./sse";
import { attachmentsOf, textOf } from "./tree";
import {
  ChatError, type ChatErrorKind, type ChatModel, type Message, type ReplyEvent, type Turn, type Verification,
} from "./types";

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Plain request and response: the reply ends with its stream. */
export interface CompletionsClient {
  verify(signal: AbortSignal): Promise<void>;
  listModels(signal: AbortSignal): Promise<ChatModel[]>;
  /** Streams one reply. It ends normally only after a `finish` event. */
  reply(request: CompletionRequest, signal: AbortSignal): AsyncIterable<ReplyEvent>;
}

export type CompletionRequest = Pick<Turn, "model" | "messages" | "instructions" | "resume">;

export interface CompletionsOptions {
  /** The API root, such as `http://127.0.0.1:8787/v1`. */
  baseUrl: string;
  /** The channel's `fetch`; it owns the encryption and the peer's identity. */
  fetch: Fetch;
  headers?: () => Record<string, string>;
  /** Proves the secure hardware behind the channel; throws when it cannot. */
  verify: (signal: AbortSignal) => Promise<void>;
  /** Checks what the service signed for a finished reply, where the channel can. */
  verifyReply?: (response: Response, signal: AbortSignal) => Promise<Verification>;
  /** Maps a failure of the channel itself, such as a refused attestation. */
  channelError?: (error: unknown) => ChatError | undefined;
}

/** Streaming Chat Completions over any `fetch`. */
export function completionsClient(options: CompletionsOptions): CompletionsClient {
  const request = async (path: string, init: RequestInit): Promise<Response> => {
    let response: Response;
    try {
      response = await options.fetch(`${options.baseUrl}${path}`, {
        ...init,
        headers: { ...options.headers?.(), ...(init.body ? { "Content-Type": "application/json" } : {}) },
      });
    } catch (error) {
      throw asChatError(error, init.signal, options.channelError) ?? new ChatError("network", "Could not reach the service.");
    }
    if (!response.ok) throw httpError(response.status, await response.text().catch(() => ""));
    return response;
  };

  return {
    async verify(signal) {
      try {
        await options.verify(signal);
      } catch (error) {
        throw asChatError(error, signal, options.channelError) ?? new ChatError("verification", "The secure hardware could not be verified.");
      }
    },

    async listModels(signal) {
      const body: unknown = await (await request("/models", { signal })).json();
      const data = isRecord(body) && Array.isArray(body.data) ? body.data : [];
      return data.flatMap(chatModel);
    },

    async *reply(completion, signal) {
      const response = await request("/chat/completions", {
        method: "POST", signal, body: JSON.stringify(completionBody(completion)),
      });
      if (!response.body) throw new ChatError("service", "The service sent an empty reply.");
      if (options.verifyReply) yield { type: "verification", verification: { state: "verifying" } };
      let finished = false;
      let cut: "length" | "filter" | undefined;
      try {
        for await (const data of sseData(response.body)) {
          if (data === "[DONE]") {
            finished = true;
            break;
          }
          const chunk = parseChunk(data);
          if (chunk.finishReason) {
            finished = true;
            if (chunk.finishReason === "error") throw new ChatError("service", "The model could not finish the reply. Try again.");
            cut = chunk.finishReason === "length" ? "length" : chunk.finishReason === "content_filter" ? "filter" : undefined;
          }
          yield* chunk.events;
        }
      } catch (error) {
        throw asChatError(error, signal, options.channelError) ?? new ChatError("interrupted", "The connection was lost before the reply finished.");
      }
      if (!finished) throw new ChatError("interrupted", "The connection was lost before the reply finished.");
      yield { type: "finish", cut };
      if (options.verifyReply) yield { type: "verification", verification: await options.verifyReply(response, signal) };
    },
  };
}

const RESUME = "Your last reply was cut off. Go on exactly where it ended, without repeating anything or commenting on it.";

function completionBody({ model, messages, instructions, resume }: CompletionRequest) {
  return {
    model, stream: true, stream_options: { include_usage: true },
    messages: [
      ...(instructions ? [{ role: "system" as const, content: instructions }] : []),
      ...messages.flatMap(wireMessage),
      ...(resume ? [{ role: "user" as const, content: RESUME }] : []),
    ],
  };
}

type WirePart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

/** A failed or empty reply is not part of what the model said, and neither is its reasoning. */
function wireMessage(message: Message): { role: Message["role"]; content: string | WirePart[] }[] {
  const text = textOf(message);
  if (message.role === "assistant") return text ? [{ role: "assistant", content: text }] : [];
  const attachments = attachmentsOf(message);
  if (!attachments.length) return [{ role: "user", content: text }];
  return [{
    role: "user",
    content: [
      ...attachments.map((part): WirePart => part.type === "image"
        ? { type: "image_url", image_url: { url: part.dataUrl } }
        : { type: "text", text: `File: ${part.name}\n\n${part.text}` }),
      ...(text ? [{ type: "text" as const, text }] : []),
    ],
  }];
}

function parseChunk(data: string): { events: ReplyEvent[]; finishReason?: string } {
  let chunk: unknown;
  try {
    chunk = JSON.parse(data);
  } catch {
    throw new ChatError("service", "The service sent a reply this app cannot read.");
  }
  if (!isRecord(chunk)) return { events: [] };
  // An error after the headers were sent arrives inside the stream.
  if (chunk.error) throw httpError(200, data);
  const usage = isRecord(chunk.usage) ? chunk.usage : {};
  const counted: ReplyEvent[] = typeof usage.prompt_tokens === "number" && typeof usage.completion_tokens === "number"
    ? [{ type: "usage", usage: { input: usage.prompt_tokens, output: usage.completion_tokens } }] : [];
  const choice: unknown = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
  // The count comes in a last chunk of its own, without a choice.
  if (!isRecord(choice)) return { events: counted };
  const delta = isRecord(choice.delta) ? choice.delta : {};
  const events: ReplyEvent[] = counted;
  // Servers name the reasoning text either way (vLLM and SGLang, OpenRouter).
  const reasoning = delta.reasoning_content ?? delta.reasoning;
  if (typeof reasoning === "string" && reasoning) events.push({ type: "reasoning", text: reasoning });
  if (typeof delta.content === "string" && delta.content) events.push({ type: "text", text: delta.content });
  return { events, finishReason: typeof choice.finish_reason === "string" ? choice.finish_reason : undefined };
}

const QUOTA_CODES = new Set(["insufficient_quota", "credit_balance_exhausted", "insufficient_credits"]);

const MESSAGES: Partial<Record<ChatErrorKind, string>> = {
  quota: "Your credit is used up.",
  rateLimit: "Too many requests. Wait a moment, then try again.",
  unauthorized: "Sign in again to continue.",
  contextTooLong: "This chat is too long for the model. Start a new chat, or choose a model that reads more.",
  modelUnavailable: "This model is not available. Choose another model.",
};

export function httpError(status: number, body: string): ChatError {
  let error: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(body);
    if (isRecord(parsed) && isRecord(parsed.error)) error = parsed.error;
  } catch {
    // A proxy's HTML page says nothing the user can act on.
  }
  const declared = [error.code, error.type].filter((value) => typeof value === "string");
  const kind: ChatErrorKind = status === 402 || declared.some((code) => QUOTA_CODES.has(code)) ? "quota"
    : status === 429 || declared.includes("rate_limit_exceeded") ? "rateLimit"
    : declared.includes("context_length_exceeded") ? "contextTooLong"
    : declared.includes("model_not_found") ? "modelUnavailable"
    : status === 401 || status === 403 ? "unauthorized"
    : status >= 400 && status < 500 ? "invalidRequest"
    : "service";
  const message = typeof error.message === "string" ? error.message : undefined;
  return new ChatError(kind, MESSAGES[kind] ?? message ?? "The service could not answer. Try again.");
}

function asChatError(error: unknown, signal: AbortSignal | null | undefined, channelError: CompletionsOptions["channelError"]): unknown {
  // The engine asked for an abort and reports it itself.
  if (error instanceof ChatError || signal?.aborted) return error;
  return channelError?.(error);
}

function chatModel(value: unknown): ChatModel[] {
  if (!isRecord(value) || typeof value.id !== "string") return [];
  const endpoints = value.supported_endpoints;
  if (Array.isArray(endpoints) && !endpoints.includes("/v1/chat/completions")) return [];
  const inputs = Array.isArray(value.input_modalities) ? value.input_modalities : ["text"];
  if (!inputs.includes("text")) return [];
  return [{
    id: value.id,
    name: typeof value.name === "string" ? value.name : value.id,
    description: typeof value.description === "string" ? value.description : undefined,
    acceptsImages: inputs.includes("image"),
    contextLength: positive(value.context_length),
    maxOutput: positive(value.max_output_length),
  }];
}

const positive = (value: unknown) => typeof value === "number" && value > 0 ? value : undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
