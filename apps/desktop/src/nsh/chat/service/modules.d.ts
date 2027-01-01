// What chat-web/build.mjs puts into ./web.
declare module "*/web/verifier.js" {
  export interface Line { id: string; status: "pass" | "fail" | "skip" | "info"; detail?: string }
  export interface Transcript {
    lines: Line[];
    verdict: { verified: boolean; line: string };
    verification: { workloadKeysetDigest?: string; keyset?: { not_after: number } };
    composeHash?: string;
    /** The vendor's certificates could not be fetched, or do not hold now, so the hardware is neither proven nor refuted. */
    hardwareUnchecked?: string;
    /** They do not hold now. */
    hardwareDated?: boolean;
    report?: Readonly<Record<string, unknown>>;
    nonce?: string | null;
  }
  /** The check of a report, which the page has done in the worker. */
  export type ReportTranscript = (report: object, nonce: string | null, options: { now?: number; acceptedReleases?: readonly object[] }) => Promise<Transcript>;
  /** Of which build it is. The worker has the same. */
  export const build: string;
  export function createOhttpFetch(options: { gateway: string; acceptedReleases: readonly object[]; fetch?: typeof fetch; reportTranscript: ReportTranscript }): {
    fetch: (url: string, init: RequestInit) => Promise<Response>;
    confirm: () => Promise<{ keyConfig: string; transcript: Transcript }>;
  };
  export class OhttpError extends Error {
    readonly code: "attestation" | "ohttp-key" | "date" | "refused" | "incomplete" | "invalid-response" | "unsupported-request";
    readonly status?: number;
    readonly transcript?: Transcript;
  }
  export function readReleaseList(list: { url: string; root: object }, values: {
    getItem(key: string): Promise<string | null>;
    setItem(key: string, value: string): Promise<void>;
    removeItem(key: string): Promise<void>;
    keys(): Promise<string[]>;
  }): Promise<{ service: object[]; gateway: object[]; expires: number }>;
  export function verifyReceipt(receipt: object, keyset: object, digest: string): Promise<{ ok: boolean; checks: { name: string; ok: boolean; detail?: string }[] }>;
}
declare module "*/web/records.js" {
  type Place = [key: Uint8Array, vault: string, chat: string];
  export default function start(options: { module_or_path: string }): Promise<unknown>;
  export function sealRecord(...record: [...Place, record: string, revision: number, content: Uint8Array]): Uint8Array<ArrayBuffer>;
  export function openRecord(...record: [...Place, record: string, revision: number, sealed: Uint8Array]): Uint8Array<ArrayBuffer>;
  export function sealBlob(...blob: [...Place, blob: string, content: Uint8Array]): Uint8Array<ArrayBuffer>;
  export function openBlob(...blob: [...Place, blob: string, sealed: Uint8Array]): Uint8Array<ArrayBuffer>;
}
