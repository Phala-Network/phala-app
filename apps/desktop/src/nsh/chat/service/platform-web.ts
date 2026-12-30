// The chat service from a browser. The verifier and the encryption are large, so
// they load with the first use. chat-web/build.mjs builds them.
import { host } from "nsh";
import { type ChannelCheckId, type ChannelProof, ChatError } from "../engine/types";
import type { SealedChannel, ServicePlatform } from "./channel";
import type { Transcript } from "./web/verifier.js";
import wasm from "./web/records.wasm?url";

export interface Credential {
  issuer: string;
  token: string;
}

export interface Releases {
  /** The chat service's own, `sealed-service-measurements/v1`. */
  service: readonly object[];
  /** The gateways' that may have signed a receipt. */
  gateway: readonly object[];
}

const verifier = () => import("./web/verifier.js");

let sealing: Promise<typeof import("./web/records.js")> | undefined;
const records = () => sealing ??= import("./web/records.js").then(async (module) => {
  await module.default({ module_or_path: String(await host.call("asset.url", wasm)) });
  return module;
});

/** Which of the verifier's lines each check stands for. */
const LINES: Record<ChannelCheckId, readonly string[]> = { hardware: ["id-1", "id-2", "id-3"], release: ["id-4"], key: ["id-6"] };

function proofOf({ lines, composeHash, verification, report, nonce }: Transcript): ChannelProof {
  const facts = [["Compose hash", composeHash], ["Keyset digest", verification.workloadKeysetDigest]];
  return {
    at: Date.now(),
    checks: (["hardware", "release", "key"] as const).map((id) => {
      const made = LINES[id].map((line) => lines.find((found) => found.id === line));
      const bad = made.find((line) => line?.status !== "pass");
      return { id, passed: made.every((line) => line?.status === "pass"), detail: (bad ?? made[0])?.detail };
    }),
    facts: facts.flatMap(([name, value]) => value ? [{ name: name!, value }] : []),
    evidence: { nonce, report },
  };
}

function openChannel(origin: string, releases: Releases, credential: () => Credential): SealedChannel {
  const client = verifier().then(({ createOhttpFetch }) => createOhttpFetch({ gateway: origin, acceptedReleases: releases.service }));
  /** What a failure leaves open: whether the request arrived. */
  const explained = async (error: unknown, report?: (proof: ChannelProof) => void): Promise<never> => {
    const { OhttpError } = await verifier();
    if (!(error instanceof OhttpError)) throw new ChatError("network", "The service could not be reached.");
    switch (error.code) {
      case "attestation":
        if (error.transcript) report?.(proofOf(error.transcript));
        throw new ChatError("verification", error.message);
      case "refused":
        if (error.status === 413) throw new ChatError("tooLarge", "The request is too large.");
        throw new ChatError("network", error.message);
      case "date":
        throw new ChatError("network", "The clock of this device is wrong.");
      case "unsupported-request":
        throw new ChatError("invalidRequest", error.message);
      default:
        // The new key is checked before the next request.
        throw new ChatError("interrupted", error.message);
    }
  };
  return {
    async confirm(_signal, report) {
      const { transcript } = await client.then((ready) => ready.confirm()).catch((error) => explained(error, report));
      report(proofOf(transcript));
    },
    async send({ method, path, headers, body }, signal) {
      const { issuer, token } = credential();
      const response = await client.then((ready) => ready.fetch(`${origin}${path}`, {
        method, signal, body: body as Uint8Array<ArrayBuffer>, headers: { ...headers, authorization: `Bearer ${token}`, "x-issuer": issuer },
      })).catch((error) => explained(error));
      return { status: response.status, body: response.body ?? new ReadableStream({ start: (controller) => controller.close() }) };
    },
  };
}

export const webPlatform = (releases: Releases, credential: () => Credential): ServicePlatform => ({
  openChannel: (origin) => openChannel(origin, releases, credential),
  cipher: {
    sealRecord: async (key, { vault, chat, record, revision }, content) => (await records()).sealRecord(key, vault, chat, record, revision, content),
    openRecord: async (key, { vault, chat, record, revision }, sealed) => (await records()).openRecord(key, vault, chat, record, revision, sealed),
    sealBlob: async (key, { vault, chat, blob }, content) => (await records()).sealBlob(key, vault, chat, blob, content),
    openBlob: async (key, { vault, chat, blob }, sealed) => (await records()).openBlob(key, vault, chat, blob, sealed),
  },
  async refuteReceipt(receipt, { nonce, report }) {
    const { reportTranscript, verifyReceipt } = await verifier();
    // The report proved the key when the receipt was signed, and may have expired since.
    const servedAt = Number(receipt.served_at);
    const now = Math.min(Math.floor(Date.now() / 1000), Number.isSafeInteger(servedAt) ? servedAt : Infinity);
    const { lines, verification } = await reportTranscript(report, nonce, { now, acceptedReleases: releases.gateway });
    const bad = [...LINES.hardware, ...LINES.release].map((id) => lines.find((line) => line.id === id)).find((line) => line?.status !== "pass");
    if (bad || !verification.keyset || !verification.workloadKeysetDigest) return bad?.detail ?? "The gateway's report is incomplete.";
    const { ok, checks } = await verifyReceipt(receipt, verification.keyset, verification.workloadKeysetDigest);
    return ok ? undefined : checks.find((check) => !check.ok)?.detail ?? "The signature is wrong.";
  },
});
