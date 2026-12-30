// The chat service from a browser. The verifier and the encryption are large, so
// they load with the first use. chat-web/build.mjs builds them.
import { host } from "nsh";
import type { ChannelCheckId, ChannelProof } from "../engine/types";
import type { KeyValues } from "../engine/storage";
import { channelError, NotVerified, type ReleaseList, type Releases, type SealedChannel, type ServicePlatform, unreadableList } from "./channel";
import { type AcceptedReleases, fixedReleases, listedChannel, listedReleases } from "./releases";
import type { Transcript } from "./web/verifier.js";
import wasm from "./web/records.wasm?url";

export interface Credential {
  issuer: string;
  token: string;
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
  const explained = async (error: unknown, report?: (proof: ChannelProof) => void): Promise<never> => {
    const { OhttpError } = await verifier();
    if (!(error instanceof OhttpError)) throw channelError({ message: "" });
    const proof = error.transcript && proofOf(error.transcript);
    if (proof) report?.(proof);
    throw channelError(error, proof);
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

/** `values` keep what is known of the list. */
export const webReleases = (releases: Releases | ReleaseList, values: KeyValues): AcceptedReleases =>
  "url" in releases ? listedReleases(async () => {
    const { readReleaseList } = await verifier();
    return readReleaseList(releases, values).catch((error: Error) => { throw unreadableList(error.message, ["TypeError", "TimeoutError"].includes(error.name)); });
  }) : fixedReleases(releases);

export const webPlatform = (accepted: AcceptedReleases, credential: () => Credential): ServicePlatform => ({
  openChannel: (origin) => listedChannel(accepted, (releases) => openChannel(origin, releases, credential)),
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
    const checked = async () => {
      const { gateway } = await accepted.now();
      if (!gateway.length) throw new NotVerified("No version of the gateway is on the signed list.");
      const { lines, verification } = await reportTranscript(report, nonce, { now, acceptedReleases: gateway });
      return { verification, bad: [...LINES.hardware, ...LINES.release].map((id) => lines.find((line) => line.id === id)).find((line) => line?.status !== "pass") };
    };
    let { verification, bad } = await checked();
    if (bad?.id === LINES.release[0] && await accepted.renew()) ({ verification, bad } = await checked());
    if (bad || !verification.keyset || !verification.workloadKeysetDigest) return bad?.detail ?? "The gateway's report is incomplete.";
    const { ok, checks } = await verifyReceipt(receipt, verification.keyset, verification.workloadKeysetDigest);
    return ok ? undefined : checks.find((check) => !check.ok)?.detail ?? "The signature is wrong.";
  },
});
