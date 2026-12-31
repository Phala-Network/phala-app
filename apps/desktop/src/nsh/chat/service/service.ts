// Requests to the chat service: which instance gets them, and what its answers
// and refusals mean. services/chat/openapi.yaml has the API.
import { ChatError, type ChatErrorKind, type ChannelProof } from "../engine/types";
import { fromUtf8, readAll, utf8 } from "./bytes";
import { answerTime, type SealedChannel, type SealedReply, type SealedRequest, type ServicePlatform, Unanswered } from "./channel";

/** Longer than any answer but a stream takes, once its first byte is there. */
const TIME_LIMIT = 60_000;

const KINDS: ReadonlySet<string> = new Set<ChatErrorKind>([
  "quota", "rateLimit", "unauthorized", "forbidden", "accountUnsupported", "invalidRequest", "busy", "conflict", "binned", "tooLarge", "storageFull", "timeout",
  "modelUnavailable", "reasoningUnsupported", "contextTooLong", "verification", "notFound", "service",
]);

/** The access secret opens nothing: the key was replaced, or the vault deleted. */
const SHUT_OUT: ReadonlySet<string> = new Set(["locked", "vaultDeleted"]);

/** The service refused. */
class ServiceError extends ChatError {
  /** The service's own word, also where the chat has no kind for it: `locked`, `vaultDeleted`, `resync`, `wrongInstance`. */
  readonly code: string;
  readonly answer: Readonly<Record<string, any>>;

  constructor(answer: Readonly<Record<string, any>>) {
    const { kind, message, retry_after } = answer.error ?? {};
    super(KINDS.has(kind) ? kind : SHUT_OUT.has(kind) ? "unauthorized" : "service", message ?? "The service could not answer.", retry_after && retry_after * 1000);
    this.code = kind;
    this.answer = answer;
  }
}

export const refusedWith = (error: unknown, code: string): error is ServiceError => error instanceof ServiceError && error.code === code;

/** The service does not take the access secret any more. */
export const shutOut = (error: unknown) => error instanceof ServiceError && SHUT_OUT.has(error.code);

/** Once more when no answer came, as from a connection that hangs. Only for what does nothing more when it arrives twice: reading, and writing that names what it writes. */
const twice = <T>(attempt: () => Promise<T>, signal?: AbortSignal): Promise<T> => attempt().catch((error) => {
  if (!(error instanceof Unanswered) || signal?.aborted) throw error;
  return attempt();
});

export interface Ask extends Omit<SealedRequest, "headers" | "body"> {
  /** Sent as JSON, unless it is bytes. */
  body?: object | Uint8Array;
  /** The media type of the bytes, if they are not sealed data. */
  type?: string;
  /** The access secret of the vault meant. */
  secret?: string;
  /** The answer is no JSON: zeros may follow it, which the channel takes off again. */
  binary?: boolean;
  /** Another instance than the usual one. */
  instance?: string;
  /** Never sent again by itself: it would be billed twice, or the second answer has to be read in another way. */
  once?: boolean;
  /** Without one the request has a time limit. */
  signal?: AbortSignal;
}

export type Service = ReturnType<typeof createService>;

/** `address` is any instance's. It tells which ones there are. Every answer is about `account`, whoever signs in meanwhile. */
export function createService(platform: ServicePlatform, address: string, account: string) {
  const channels = new Map<string, SealedChannel>();
  let home: Promise<string> | undefined;
  /** A machine did not answer, or could not be verified, since the last check. */
  let lost = false;

  /** The list is not trusted: whichever instance is used proves itself first. */
  const list = (origin: string): Promise<{ url: string; accepting: boolean }[]> => twice(async () => {
    try {
      const answer = await fetch(new URL("/v1/instances", origin), { credentials: "omit", signal: AbortSignal.timeout(answerTime()) });
      const { instances }: { instances: { url: string; accepting: boolean }[] } = await answer.json();
      return instances.filter(({ url }) => new URL(url).protocol === new URL(address).protocol);
    } catch {
      throw new Unanswered();
    }
  });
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
    if (!channel) channels.set(origin, (channel = platform.openChannel(origin, account)));
    return channel;
  };

  /** The caller reads the answer to its end: a connection with the rest of one takes no other request. */
  const open = (ask: Ask): Promise<SealedReply> => ask.once ? sendOnce(ask) : twice(() => sendOnce(ask), ask.signal);
  const sendOnce = async ({ method, path, body, type, secret, binary, instance: other, signal }: Ask): Promise<SealedReply> => {
    const origin = other ?? await instance();
    const bytes = body instanceof Uint8Array;
    const content = body && (bytes ? body : utf8(JSON.stringify(body)));
    let reply: SealedReply;
    try {
      reply = await channelTo(origin).send({
        method, path,
        headers: { ...(body && { "content-type": bytes ? type ?? "application/octet-stream" : "application/json" }), ...(secret && { "x-access-secret": secret }), ...(binary && { "accept-padding": "?1" }) },
        body: content,
      }, signal ?? AbortSignal.timeout(TIME_LIMIT + answerTime(content?.length)));
    } catch (error) {
      if (error instanceof ChatError && ["network", "verification"].includes(error.kind)) lost = true;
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

  const read = async (ask: Ask) => readAll((await open(ask)).body);

  return {
    open,
    /** For an answer that says nothing more. */
    send: async (ask: Ask) => void await read(ask),
    /** Sends, and reads the answer's JSON. */
    ask: async <T>(ask: Ask): Promise<T> => JSON.parse(fromUtf8(await read(ask))),
    /** After a refused run: goes to another instance if this one takes none before its update, which only it knows. False when it stays. */
    async leaveDraining(): Promise<boolean> {
      const from = await instance();
      const listed = await list(from);
      if (listed.find(({ url }) => url === from)?.accepting !== false) return false;
      const next = oneOf(listed.filter(({ url, accepting }) => url !== from && accepting));
      if (next) home = Promise.resolve(next);
      return Boolean(next);
    },
    /** Checks the service, with `again` even if it passed before. Else the channel in use says whether its proof still holds. */
    async verify(signal: AbortSignal, report: (proof: ChannelProof) => void, again: boolean) {
      let anew = again || lost;
      lost = false;
      await twice(async () => {
        if (anew) home = undefined;
        const origin = await instance();
        if (anew) channels.delete(origin);
        anew = true;
        await channelTo(origin).confirm(signal, report);
      }, signal);
    },
  };
}

/** Requests with the access secret of one vault. */
export interface VaultService {
  open(ask: Omit<Ask, "secret">): Promise<SealedReply>;
  send(ask: Omit<Ask, "secret">): Promise<void>;
  ask<T>(ask: Omit<Ask, "secret">): Promise<T>;
}

const unasked = () => Promise.reject(new Unanswered());
/** For chats that are read from the device's copy alone: nothing is asked. */
export const copyOnly: Service = { open: unasked, send: unasked, ask: unasked, leaveDraining: unasked, verify: unasked };

/** Calls `onShutOut` when the service does not take the secret any more. */
export function inVault(service: Service, secret: Promise<string>, onShutOut: () => void): VaultService {
  const noticed = (error: unknown): never => {
    if (shutOut(error)) onShutOut();
    throw error;
  };
  return {
    open: async (ask) => service.open({ ...ask, secret: await secret }).catch(noticed),
    send: async (ask) => service.send({ ...ask, secret: await secret }).catch(noticed),
    ask: async <T>(ask: Omit<Ask, "secret">) => service.ask<T>({ ...ask, secret: await secret }).catch(noticed),
  };
}
