import { expect, test } from "nsh/test";
import { nativeVaultDevice, openNativeDevice, type SealedValues } from "./device-native";
import { KeyLost } from "./engine/sealed";
import { createDrafts } from "./engine/drafts";
import { holdKey, newAccountKey } from "./service/keys";
import type { ChatHostModule } from "./service/platform-native";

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
  const start = async (account: string) => createDrafts({ storage: await openNativeDevice(files)(account), isStored: async () => false, isThere: async () => false });
  const drafts = await start("alice");
  drafts.keep("chat", kept("a plan"));
  await drafts.flush();
  const found = await (await start("alice")).load();
  expect(found.get("chat")).toEqual({ text: "a plan", attachments: kept("").attachments, queue: [], edits: [], joined: [] });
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

test("signing out leaves nothing of the account: no key, copy or draft, and no late write", async () => {
  const { files, saved } = host();
  const copies = new Map<string, string>();
  class ChatCopy {
    get = async (key: string) => copies.get(key);
    set = async (key: string, value: string) => { await null; copies.set(key, value); };
    remove = async (key: string) => void copies.delete(key);
    keys = async () => [...copies.keys()];
    write = async (changes: string) => { await null; for (const [key, value] of JSON.parse(changes)) copies.set(key, value); };
  }
  const device = nativeVaultDevice(files, { ChatCopy, ChatCopies: { clear: async () => copies.clear() } } as unknown as ChatHostModule);
  const raw = newAccountKey();
  for (const account of ["alice", "bob"]) await device.writeKey(account, await holdKey(raw, { vault: "v", version: 1 }), raw);
  const copy = device.openCopy("alice", "v");
  await copy.setItem("cursor/", "1");
  const drafts = await device.openDrafts("alice", "v");
  const draft = { chat: "new", id: "new", revision: 1, data: "half a thought" };
  await drafts.write(draft);
  expect((await (await device.openDrafts("alice", "other")).heads()).length).toBe(0);

  const late = [copy.setItem("cursor/", "2"), copy.write([["chat/one", "3"]])];
  await device.forget("alice");
  await Promise.allSettled(late);
  expect([copies.size, [...saved.keys()], await device.readKey("alice")]).toEqual([0, ["vault.bob"], undefined]);
  for (const write of [copy.setItem("cursor/", "3"), copy.write([["cursor/", "3"]])]) expect(await write.then(() => true, () => false)).toBe(false);
  expect(copies.size).toBe(0);

  // A key whose writing began before is not left behind either.
  const { set } = files;
  files.set = async (...item) => { await new Promise((resolve) => setTimeout(resolve, 10)); await set(...item); };
  const writing = device.writeKey("alice", await holdKey(raw, { vault: "v", version: 1 }), raw);
  await device.forget("alice");
  await writing;
  expect([[...saved.keys()], await device.readKey("alice")]).toEqual([["vault.bob"], undefined]);
});
