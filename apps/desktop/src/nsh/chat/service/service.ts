// Requests to the chat service: which instance gets them, and what its answers
// and refusals mean. services/chat/openapi.yaml has the API.
import { ChatError, type ChatErrorKind, type ChannelProof } from "../engine/types";
import { fromUtf8, readAll, utf8 } from "./bytes";
import type { SealedChannel, SealedReply, SealedRequest, ServicePlatform } from "./channel";

/** Longer than any answer but a stream takes. */
const TIME_LIMIT = 60_000;

const KINDS: ReadonlySet<string> = new Set<ChatErrorKind>([
  "quota", "rateLimit", "unauthorized", "forbidden", "invalidRequest", "busy", "conflict", "binned", "tooLarge", "storageFull", "timeout",
  "modelUnavailable", "contextTooLong", "verification", "notFound", "service",
]);

/** The service refused. */
export class ServiceError extends ChatError {
  /** The service's own word, also where the chat has no kind for it: `locked`, `resync`, `wrongInstance`. */
  readonly code: string;
  readonly answer: Readonly<Record<string, any>>;

  constructor(answer: Readonly<Record<string, any>>) {
    const { kind, message, retry_after } = answer.error ?? {};
    super(KINDS.has(kind) ? kind : kind === "locked" ? "unauthorized" : "service", message ?? "The service could not answer.", retry_after && retry_after * 1000);
    this.code = kind;
    this.answer = answer;
  }
}

export const refusedWith = (error: unknown, code: string): error is ServiceError => error instanceof ServiceError && error.code === code;

export interface Ask extends Omit<SealedRequest, "headers" | "body"> {
  /** Sent as JSON, unless it is bytes. */
  body?: object | Uint8Array;
  /** The media type of the bytes, if they are not sealed data. */
  type?: string;
  /** The access secret of the vault meant. */
  secret?: string;
  /** Another instance than the usual one. */
  instance?: string;
  /** Without one the request has a time limit. */
  signal?: AbortSignal;
}

export type Service = ReturnType<typeof createService>;

/** `address` is any instance's. It tells which ones there are. */
export function createService(platform: ServicePlatform, address: string) {
  const channels = new Map<string, SealedChannel>();
  let home: Promise<string> | undefined;

  /** The list is not trusted: whichever instance is used proves itself first. */
  const list = async (origin: string): Promise<{ url: string; accepting: boolean }[]> => {
    try {
      const answer = await fetch(new URL("/v1/instances", origin), { credentials: "omit", signal: AbortSignal.timeout(TIME_LIMIT) });
      const { instances }: { instances: { url: string; accepting: boolean }[] } = await answer.json();
      return instances.filter(({ url }) => new URL(url).protocol === new URL(address).protocol);
    } catch {
      throw new ChatError("network", "The service could not be reached.");
    }
  };
  const oneOf = (listed: readonly { url: string }[]) => listed[Math.floor(Math.random() * listed.length)]?.url;
  const choose = async (): Promise<string> => {
    const listed = await list(address);
    const chosen = oneOf(listed.filter(({ accepting }) => accepting)) ?? oneOf(listed);
    if (!chosen) throw new ChatError("service", "The service has no instance now.");
    return chosen;
  };
  const instance = () => home ??= choose().catch((error) => {
    home = undefined;
    throw error;
  });
  const channelTo = (origin: string) => {
    let channel = channels.get(origin);
    if (!channel) channels.set(origin, (channel = platform.openChannel(origin)));
    return channel;
  };

  const send = async ({ method, path, body, type, secret, instance: other, signal }: Ask): Promise<SealedReply> => {
    const origin = other ?? await instance();
    const bytes = body instanceof Uint8Array;
    let reply: SealedReply;
    try {
      reply = await channelTo(origin).send({
        method, path,
        headers: { ...(body && { "content-type": bytes ? type ?? "application/octet-stream" : "application/json" }), ...(secret && { "x-access-secret": secret }) },
        body: body && (bytes ? body : utf8(JSON.stringify(body))),
      }, signal ?? AbortSignal.timeout(TIME_LIMIT));
    } catch (error) {
      // The next request may find another instance.
      if (!other && error instanceof ChatError && error.kind === "network") home = undefined;
      throw error;
    }
    if (reply.status < 400) return reply;
    const text = fromUtf8(await readAll(reply.body));
    let answer = {};
    try {
      answer = JSON.parse(text);
    } catch {
      // Not in the service's own words, so it says nothing more.
    }
    throw new ServiceError(answer);
  };

  return {
    send,
    /** Sends, and reads the answer's JSON. */
    ask: async <T>(ask: Ask): Promise<T> => JSON.parse(fromUtf8(await readAll((await send(ask)).body))),
    /** After a refused run: goes to another instance if this one takes none before its update, which only it knows. False when it stays. */
    async leaveDraining(): Promise<boolean> {
      const from = await instance();
      const listed = await list(from);
      if (listed.find(({ url }) => url === from)?.accepting !== false) return false;
      const next = oneOf(listed.filter(({ url, accepting }) => url !== from && accepting));
      if (next) home = Promise.resolve(next);
      return Boolean(next);
    },
    /** Checks the service anew, even if it passed before. */
    async verify(signal: AbortSignal, report: (proof: ChannelProof) => void) {
      home = undefined;
      const origin = await instance();
      channels.delete(origin);
      await channelTo(origin).confirm(signal, report);
    },
  };
}

/** Requests with the access secret of one vault. */
export interface VaultService {
  send(ask: Omit<Ask, "secret">): Promise<SealedReply>;
  ask<T>(ask: Omit<Ask, "secret">): Promise<T>;
}

/** `onLocked`: the service does not take the secret any more, as after the key was replaced or the vault deleted. */
export function inVault(service: Service, secret: Promise<string>, onLocked: () => void): VaultService {
  const noticed = (error: unknown): never => {
    if (refusedWith(error, "locked")) onLocked();
    throw error;
  };
  return {
    send: async (ask) => service.send({ ...ask, secret: await secret }).catch(noticed),
    ask: async <T>(ask: Omit<Ask, "secret">) => service.ask<T>({ ...ask, secret: await secret }).catch(noticed),
  };
}
