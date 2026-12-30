// What a platform brings to reach the chat service: the sealed channel, the
// encryption of chats, and the check of a gateway's report. The rest is shared.
import type { ChannelProof, Receipt } from "../engine/types";

export interface SealedRequest {
  method: "GET" | "PUT" | "POST" | "DELETE";
  /** Path and query. */
  path: string;
  headers?: Readonly<Record<string, string>>;
  body?: Uint8Array;
}

export interface SealedReply {
  status: number;
  body: ReadableStream<Uint8Array>;
}

/**
 * One instance of the service. A key is used only after its report passed every
 * check. Nothing is ever sent outside the seal, and nothing that may have
 * arrived is sent again. Methods throw `ChatError`: `verification` when a check
 * fails, `network` or `interrupted` when the outcome is not known.
 */
export interface SealedChannel {
  /** Checks the instance now. `report` gets the results, those of a failed check too. */
  confirm(signal: AbortSignal, report: (proof: ChannelProof) => void): Promise<void>;
  /** Sends with the user's credential, which this module never sees. */
  send(request: SealedRequest, signal: AbortSignal): Promise<SealedReply>;
}

/** XChaCha20-Poly1305 as services/chat/openapi.yaml describes it. Opening throws for anything but the very same place. */
export interface RecordCipher {
  sealRecord(key: Uint8Array, place: RecordPlace, content: Uint8Array): Promise<Uint8Array>;
  openRecord(key: Uint8Array, place: RecordPlace, sealed: Uint8Array): Promise<Uint8Array>;
  sealBlob(key: Uint8Array, place: BlobPlace, content: Uint8Array): Promise<Uint8Array>;
  openBlob(key: Uint8Array, place: BlobPlace, sealed: Uint8Array): Promise<Uint8Array>;
}

export interface RecordPlace {
  vault: string;
  chat: string;
  record: string;
  revision: number;
}

export type BlobPlace = Omit<RecordPlace, "record" | "revision"> & { blob: string };

/** A gateway's report, and the nonce it answers. */
export interface GatewayReport {
  nonce: string;
  report: Readonly<Record<string, unknown>>;
}

export interface ServicePlatform {
  openChannel(origin: string): SealedChannel;
  cipher: RecordCipher;
  /** Why the receipt proves nothing: its signature, or the hardware and release behind the key. Nothing when it does. */
  refuteReceipt(receipt: Receipt, gateway: GatewayReport): Promise<string | undefined>;
}
