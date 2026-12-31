import { expect, test } from "nsh/test";
import type { ChannelProof } from "../engine/types";
import { type ChatHostModule, nativePlatform } from "./platform-native";
import { fixedReleases } from "./releases";

test("a check that fails before it has a report shows none, not the one that passed before", async () => {
  const proofOf = (nonce: string, passed: boolean) => JSON.stringify({ at: 1000, checks: [{ id: "hardware", passed }], evidence: { nonce } });
  let [proof, made, fault] = ["", undefined as string | undefined, undefined as string | undefined];
  class ChatChannel {
    async confirm() { proof = made ?? proof; if (fault) throw Object.assign(new Error(fault), { code: fault }); }
    proof() { return proof; }
  }
  const channel = nativePlatform({ ChatChannel } as unknown as ChatHostModule, fixedReleases({ service: [{}], gateway: [] })).openChannel("https://a.example", "one");
  const check = async () => {
    const shown: unknown[] = [];
    const result = await channel.confirm(new AbortController().signal, ({ checks, evidence }: ChannelProof) => { shown.push([evidence.nonce, checks[0]!.passed]); })
      .then(() => "passed", (error) => error.kind);
    return { result, shown };
  };
  made = proofOf("first", true);
  expect(await check()).toEqual({ result: "passed", shown: [["first", true]] });
  // The proof still holds.
  expect(await check()).toEqual({ result: "passed", shown: [["first", true]] });
  fault = "unreachable";
  expect(await check()).toEqual({ result: "network", shown: [] });
  fault = "attestation";
  made = proofOf("second", false);
  expect(await check()).toEqual({ result: "verification", shown: [["second", false]] });
});
