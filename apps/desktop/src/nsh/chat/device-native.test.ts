import { expect, test } from "nsh/test";
import { openNativeDevice, type SealedValues } from "./device-native";
import { KeyLost } from "./engine/sealed";
import { createDrafts } from "./engine/drafts";

/** Stands in for the host: what `sealed_values.rs` answers, without a key store. */
function host(state = "ready") {
  const cleared: string[] = [];
  const saved = new Map<string, Map<string, string>>();
  const files: SealedValues = {
    open: async (account) => state === "ready" ? { state, items: [...saved.get(account) ?? []], unreadable: 0 } : { state },
    set: async (account, key, data) => void saved.set(account, (saved.get(account) ?? new Map()).set(key, data)),
    clear: async (account) => { cleared.push(account); saved.delete(account); state = "ready"; },
    remove: async (account, key) => void saved.get(account)?.delete(key),
  };
  return { files, saved, cleared };
}

const kept = (text: string) => ({ text, attachments: [{ type: "image" as const, id: "one", name: "one.png", dataUrl: "data:image/png;base64,AA" }], sending: [], queue: [] });

test("drafts go to the sealed files of their account and come back after a restart", async () => {
  const { files, saved } = host();
  const start = async (account: string) => createDrafts({ storage: await openNativeDevice(files)(account), isStored: async () => false });
  const drafts = await start("alice");
  drafts.keep("chat", kept("a plan"));
  await drafts.flush();
  const found = await (await start("alice")).load();
  expect(found.get("chat")).toEqual({ text: "a plan", attachments: kept("").attachments, queue: [] });
  expect((await (await start("bob")).load()).size).toBe(0);
  drafts.keep("chat", { text: "", attachments: [], sending: [], queue: [] });
  await drafts.flush();
  expect(saved.get("drafts.alice")!.size).toBe(0);
});

test("without the system's key nothing is opened or written", async () => {
  for (const state of ["storeUnavailable", "locked", "keyMissing"]) {
    const { files, saved, cleared } = host(state);
    const failed: unknown = await openNativeDevice(files)("alice").then(() => undefined, (error: unknown) => error);
    // Only a key that is gone may be started over, and nothing does so by itself.
    expect([failed instanceof Error, failed instanceof KeyLost, saved.size, cleared]).toEqual([true, state === "keyMissing", 0, []]);
  }
});
