// The chat service from a browser. The verifier and the encryption are large, so
// they load beside the app, and the check of a report runs in a worker. chat-web/build.mjs builds them.
import { host } from "nsh";
import { type ChannelCheckId, type ChannelProof, ChatError } from "../engine/types";
import type { KeyValues } from "../engine/storage";
import { part } from "../part";
import { answerTime, channelError, contentOf, dated, type ReleaseList, type Releases, type SealedChannel, type ServicePlatform, unreadableList } from "./channel";
import { type AcceptedReleases, fixedReleases, listedChannel, listedReleases, refuted } from "./releases";
import { reportCheck } from "./report-check";
import program from "./web/hardware.wasm?url";
// To ship it with that.
import "./web/hardware-licenses.txt?url";
import thread from "./web/report.js?url";
import type { Transcript } from "./web/verifier.js";
import wasm from "./web/records.wasm?url";

export interface Credential {
  issuer: string;
  token: string;
  renewable?: boolean;
}

const address = async (asset: string) => String(await host.call("asset.url", asset));

const verifier = part(() => import("./web/verifier.js"));

const reports = reportCheck({
  build: async () => (await verifier()).build,
  start: async () => {
    const [script, check] = await Promise.all([thread, program].map(address));
    const worker = new Worker(script!, { type: "module" });
    worker.postMessage({ program: check });
    return worker;
  },
  page: document,
});

const records = part(async () => {
  const module = await import("./web/records.js");
  await module.default({ module_or_path: await address(wasm) });
  return module;
});

/** Which of the verifier's lines each check stands for. */
const LINES: Record<ChannelCheckId, readonly string[]> = { hardware: ["id-1", "id-2", "id-3"], release: ["id-4"], key: ["id-6"] };

function proofOf({ lines, composeHash, verification, report, nonce }: Transcript, at = Date.now()): ChannelProof {
  const facts = [["Compose hash", composeHash], ["Keyset digest", verification.workloadKeysetDigest]];
  return {
    at,
    checks: (["hardware", "release", "key"] as const).map((id) => {
      const made = LINES[id].map((line) => lines.find((found) => found.id === line));
      const bad = made.find((line) => line?.status !== "pass");
      return { id, passed: made.every((line) => line?.status === "pass"), detail: (bad ?? made[0])?.detail };
    }),
    facts: facts.flatMap(([name, value]) => value ? [{ name: name!, value }] : []),
    evidence: { nonce, report },
  };
}

/** Why the hardware is neither proven nor refuted. */
const undecided = ({ hardwareUnchecked: message = "", hardwareDated }: Transcript) => channelError({ code: hardwareDated ? "clock" : "attestation", message });

/** Gives up when the first byte of the answer is late. The rest of it may take longer. */
async function inTime(address: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const late = new AbortController();
  const limit = setTimeout(() => late.abort(), answerTime((init.body as Uint8Array | undefined)?.byteLength));
  try {
    return await fetch(address, { ...init, signal: init.signal ? AbortSignal.any([init.signal, late.signal]) : late.signal });
  } finally {
    clearTimeout(limit);
  }
}

function openChannel(origin: string, releases: Releases, credential: (rejected?: string) => Promise<Credential>): SealedChannel {
  const client = part(async () => (await verifier()).createOhttpFetch({ gateway: origin, acceptedReleases: releases.service, fetch: inTime, reportTranscript: reports.check }));
  const proven = dated(async () => (await (await client()).confirm()).transcript);
  const explained = async (error: unknown, report?: (proof: ChannelProof) => void): Promise<never> => {
    if (error instanceof ChatError) throw error;
    const { OhttpError } = await verifier();
    if (!(error instanceof OhttpError)) throw channelError({ message: "" });
    // Not a word about the machine: nobody looked.
    if (error.transcript?.hardwareUnchecked) throw undecided(error.transcript);
    const proof = error.transcript && proofOf(error.transcript);
    if (proof) report?.(proof);
    throw channelError(error, proof);
  };
  return {
    async confirm(_signal, report) {
      const { proof, at } = await proven().catch((error) => explained(error, report));
      report(proofOf(proof, at));
    },
    async send({ method, path, headers, body }, signal) {
      const first = await credential();
      // It would check the key itself, but then nobody knew when.
      const send = ({ issuer, token }: Credential) => proven().then(client).then((ready) => ready.fetch(`${origin}${path}`, {
        method, signal, body: body as Uint8Array<ArrayBuffer>, headers: { ...headers, authorization: `Bearer ${token}`, "x-issuer": issuer },
      })).catch((error) => explained(error));
      let response = await send(first);
      if (first.renewable && response.status === 401) {
        await response.body?.cancel();
        response = await send(await credential(first.token));
        if (response.status === 401) {
          await response.body?.cancel();
          throw new ChatError("renewal", "The service refused the renewed sign-in.");
        }
      }
      const answer = response.body ?? new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
      const size = response.headers.get("content-size");
      return { status: response.status, body: size === null ? answer : contentOf(answer, size) };
    },
  };
}

/** `values` keep what is known of the list. */
export const webReleases = (releases: Releases | ReleaseList, values: KeyValues): AcceptedReleases =>
  "url" in releases ? listedReleases(async () => {
    const { readReleaseList } = await verifier();
    return readReleaseList(releases, values).catch((error: Error) => { throw unreadableList(error.message, ["TypeError", "TimeoutError"].includes(error.name)); });
  }) : fixedReleases(releases);

/** Loads beside the first question to the service what its check needs, and ahead of use, as an update may take it off the server. A failure shows when it is used. */
export function loadAhead(accepted: AcceptedReleases) {
  reports.ready();
  void records().catch(() => {});
  void accepted.now().catch(() => {});
}

/** `credential` gives that of an account, and throws when another one is signed in. */
export const webPlatform = (accepted: AcceptedReleases, credential: (account: string, rejected?: string) => Promise<Credential>): ServicePlatform => ({
  openChannel: (origin, account) => listedChannel(accepted, (releases) => openChannel(origin, releases, (rejected) => credential(account, rejected))),
  cipher: {
    sealRecord: async (key, { vault, chat, record, revision }, content) => (await records()).sealRecord(key, vault, chat, record, revision, content),
    openRecord: async (key, { vault, chat, record, revision }, sealed) => (await records()).openRecord(key, vault, chat, record, revision, sealed),
    sealBlob: async (key, { vault, chat, blob }, content) => (await records()).sealBlob(key, vault, chat, blob, content),
    openBlob: async (key, { vault, chat, blob }, sealed) => (await records()).openBlob(key, vault, chat, blob, sealed),
  },
  async refuteReceipt(receipt, { nonce, report }) {
    const { verifyReceipt } = await verifier();
    // The report proved the key when the receipt was signed, and may have expired since.
    const servedAt = Number(receipt.served_at);
    const now = Math.min(Math.floor(Date.now() / 1000), Number.isSafeInteger(servedAt) ? servedAt : Infinity);
    return refuted(accepted, async (acceptedReleases) => {
      const found = await reports.check(report, nonce, { now, acceptedReleases });
      const { lines, verification, hardwareUnchecked } = found;
      const bad = [...LINES.hardware, ...LINES.release].filter((id) => !hardwareUnchecked || id !== "id-1")
        .map((id) => lines.find((line) => line.id === id)).find((line) => line?.status !== "pass");
      if (bad || !verification.keyset || !verification.workloadKeysetDigest) return bad?.detail ?? "The gateway's report is incomplete.";
      const { ok, checks } = await verifyReceipt(receipt, verification.keyset, verification.workloadKeysetDigest);
      if (!ok) return checks.find((check) => !check.ok)?.detail ?? "The signature is wrong.";
      // What speaks against it counts for good. This does not: the reply stays open.
      if (hardwareUnchecked) throw undecided(found);
      return undefined;
    });
  },
});
