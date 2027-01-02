// What a platform brings to reach the chat service: the sealed channel, the
// encryption of chats, and the check of a gateway's report. The rest is shared.
import { type ChannelCheckId, type ChannelProof, ChatError, type Receipt } from "../engine/types";

export interface SealedRequest {
  method: "GET" | "PUT" | "POST" | "DELETE";
  /** Path and query. */
  path: string;
  headers?: Readonly<Record<string, string>>;
  body?: Uint8Array;
}

export interface SealedReply {
  status: number;
  /** Without the zeros that `accept-padding` allows after it. */
  body: ReadableStream<Uint8Array>;
}

/**
 * One instance of the service. A key is used only after its report passed every
 * check. Nothing is ever sent outside the seal, and the channel sends nothing
 * twice that may have arrived. Methods throw `ChatError`: `verification` when a
 * check fails, `Unanswered` when no byte of an answer came within `answerTime`,
 * other ones of `network` or `interrupted` when the outcome is not known.
 */
export interface SealedChannel {
  /** Checks the instance, unless its key was checked and may still be used. `report` gets the results with the time they were made, those of a failed check too. */
  confirm(signal: AbortSignal, report: (proof: ChannelProof) => void): Promise<void>;
  /** Sends with the account's credential, which this module never sees. */
  send(request: SealedRequest, signal: AbortSignal): Promise<SealedReply>;
}

/** XChaCha20-Poly1305 as services/chat/openapi.yaml describes it. Opening throws for anything but the very same place. */
export interface RecordCipher {
  sealRecord(key: Uint8Array, place: RecordPlace, content: Uint8Array): Promise<Uint8Array>;
  openRecord(key: Uint8Array, place: RecordPlace, sealed: Uint8Array): Promise<Uint8Array>;
  sealBlob(key: Uint8Array, place: BlobPlace, content: Uint8Array): Promise<Uint8Array>;
  openBlob(key: Uint8Array, place: BlobPlace, sealed: Uint8Array): Promise<Uint8Array>;
}

interface RecordPlace {
  vault: string;
  chat: string;
  record: string;
  revision: number;
}

type BlobPlace = Omit<RecordPlace, "record" | "revision"> & { blob: string };

/** A gateway's report, and the nonce it answers. */
export interface GatewayReport {
  nonce: string;
  report: Readonly<Record<string, unknown>>;
}

export interface Releases {
  /** The chat service's own, `sealed-service-measurements/v1`. */
  service: readonly object[];
  /** The gateways' that may have signed a receipt. */
  gateway: readonly object[];
}

/** What the signed list says, until it expires. */
export interface ListedReleases extends Releases {
  expires: number;
}

/** Where the list is, and the root metadata that makes it believable. */
export interface ReleaseList {
  url: string;
  root: object;
}

export interface ServicePlatform {
  /** Its requests go out with the sign-in of this account alone, and else are refused here as `unauthorized`. */
  openChannel(origin: string, account: string): SealedChannel;
  cipher: RecordCipher;
  /** Why nobody can go by what the receipt says: its signature, or the hardware and release behind the key. Nothing when one can. Throws when that could not be found out now. */
  refuteReceipt(receipt: Receipt, gateway: GatewayReport): Promise<string | undefined>;
}

/** No byte of an answer came: the request may not have arrived. */
export class Unanswered extends ChatError {
  constructor() {
    super("network", "The service could not be reached.");
  }
}

/** How long the first byte of an answer may take in milliseconds: the service sends it once it has the whole request. chat-channel has the same. */
export const answerTime = (sent = 0) => 15_000 + sent / SLOWEST;
/** Bytes a millisecond. */
const SLOWEST = 100;

/** Adds the time to what `confirm` gives, which is the same object as long as the proof is. */
export function dated<Proof>(confirm: () => Promise<Proof>, clock = Date.now): () => Promise<{ proof: Proof; at: number }> {
  let last: { proof: Proof; at: number } | undefined;
  return async () => {
    const proof = await confirm();
    if (last?.proof !== proof) last = { proof, at: clock() };
    return last;
  };
}

/** The service could not be verified, so nothing was sent. */
export class NotVerified extends ChatError {
  /** The check that failed, if it was one of them. */
  readonly check?: ChannelCheckId;

  constructor(message: string, checks: ChannelProof["checks"] = []) {
    super("verification", message);
    this.check = checks.find(({ passed }) => !passed)?.id;
  }
}

/** There is no list of releases that holds. */
export const unreadableList = (reason: string, unreachable: boolean) => unreachable
  ? new ChatError("network", "The signed list of releases could not be reached.")
  : new NotVerified(`The signed list of releases cannot be used: ${reason}`);

/** An answer's content, when zeros follow it so that its length does not show. `size` is the header `content-size`. chat-channel has the same. */
export function contentOf(body: ReadableStream<Uint8Array>, size: string): ReadableStream<Uint8Array> {
  let left = /^\d+$/.test(size) ? Number(size) : Infinity;
  return body.pipeThrough(new TransformStream({
    transform(piece, controller) {
      if (left) controller.enqueue(piece.subarray(0, left));
      left -= Math.min(left, piece.length);
    },
    flush() {
      if (left) throw channelError({ code: "invalid-response", message: "The answer is not what the service sealed." });
    },
  }));
}

/** What an error of the channel leaves open: whether the request arrived. The web's verifier and the native module name them alike. */
export function channelError({ code, status, message }: { code?: unknown; status?: unknown; message: string }, proof?: Pick<ChannelProof, "checks">): ChatError {
  switch (code) {
    case "attestation":
      return new NotVerified(message, proof?.checks);
    case "refused":
      return status === 413 ? new ChatError("tooLarge", "The request is too large.") : new ChatError("network", message);
    case "clock":
    case "date":
      return new ChatError("clock", message);
    case "unsupported-request":
      return new ChatError("invalidRequest", message);
    case "deviceDisabled":
    case "renewal":
      return new ChatError(code, message);
    case "signed-out":
      return new ChatError("unauthorized", message);
    // The new key is checked before the next request.
    case "ohttp-key":
    case "incomplete":
    case "invalid-response":
      return new ChatError("interrupted", message);
    default:
      return new Unanswered();
  }
}
