// The ways to the account key that no page offers yet, against the service as it is.
// Shows "Passed", or what went wrong.
import { ChatChannel, ChatCopies, ChatCopy, ChatReceipts, ChatRecords, ChatReleases } from "chat-host";
import { mount, signal, Text } from "nsh";
import { nativeVaultDevice, type SealedValues } from "./src/nsh/chat/device-native";
import { randomBytes } from "./src/nsh/chat/service/bytes";
import { type KeyWrap, unwrapAccountKey, wrapAccountKey } from "./src/nsh/chat/service/keys";
import { nativePlatform, nativeReleases } from "./src/nsh/chat/service/platform-native";
import { createVaultStore, type Passkeys, type VaultState, type VaultStore } from "./src/nsh/chat/vault-store";
import { problemsSoFar, recorded } from "./Sent";
import service from "./service.json";

const host = recorded({ ChatChannel, ChatCopies, ChatCopy, ChatReceipts, ChatRecords, ChatReleases });
const device = () => {
  const kept = new Map<string, string>();
  const files: SealedValues = {
    open: async () => ({ state: "ready", items: [...kept] }),
    set: async (_, key, data) => void kept.set(key, data),
    remove: async (_, key) => kept.delete(key),
    clear: async () => { kept.clear(); return true; },
  };
  return nativeVaultDevice(files, host);
};
/** Stands in for a passkey that the user's devices share. */
const secret = randomBytes(32);
const wrapping = { secret, info: "test", removalInfo: "test" };
const passkeys: Passkeys = {
  usable: async () => true,
  has: (vaults) => vaults.some(({ wraps }) => wraps.some(({ kind }) => kind === "passkey")),
  ask: async () => ({
    async open({ wraps }) {
      for (const { kind, wrapped } of wraps) if (kind === "passkey") return unwrapAccountKey(wrapping, JSON.parse(wrapped));
      return undefined;
    },
    next: async () => false,
  }),
  wrap: async (_, __, raw): Promise<KeyWrap> => {
    const { removalVerifier, ...wrapped } = await wrapAccountKey(wrapping, raw);
    return { id: crypto.randomUUID(), kind: "passkey", wrapped: JSON.stringify(wrapped), removal_verifier: removalVerifier };
  },
};

type In<S extends VaultState["state"]> = Extract<VaultState, { state: S }>;
async function reach<S extends VaultState["state"]>(store: VaultStore, state: S, fits: (state: In<S>) => boolean = () => true): Promise<In<S>> {
  for (let tries = 0; tries < 300; tries++) {
    const now = store.state();
    if (!store.busy() && now.state === state && fits(now as In<S>)) return now as In<S>;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Waited for ${state}, but it is ${store.state().state}, ${store.error()}.`);
}
const check = (what: string, holds: boolean) => { if (!holds) throw new Error(what); };

async function run() {
  const platform = nativePlatform(host, nativeReleases(host, service.releases));
  const newDevice = () => createVaultStore({ account: "phala-test", name: "Test", addresses: service.addresses, platform, device: device(), passkeys, askLoss: async () => undefined });
  const chat = crypto.randomUUID();

  const one = newDevice();
  // The user may have other chats, of the other test.
  for (let tries = 0; one.state().state === "checking" && tries < 300; tries++) await new Promise((resolve) => setTimeout(resolve, 50));
  await one.createWithPasskey();
  const made = await reach(one, "open");
  check("The chats start with a passkey alone, and lack a code.", made.codeMissing && !made.canAddPasskey);
  await made.session.storage.write({ chat, id: chat, revision: 1, data: "kept" });
  await one.offerCode();
  const { code: first } = await reach(one, "open", ({ code }) => Boolean(code));
  await one.codeSaved();
  await reach(one, "open", ({ code, codeMissing }) => !code && !codeMissing);

  const two = newDevice();
  await reach(two, "locked");
  await two.unlockWithCode(first!);
  const there = await reach(two, "open");
  check("The code opens them on another device.", (await there.session.storage.heads())[0]?.data === "kept");
  two.skipPasskey();

  one.replaceCode();
  const { code: second } = await reach(one, "open", ({ code }) => Boolean(code));
  check("The earlier code counts until the new one is saved.", (await there.session.storage.heads()).length === 1);
  await one.codeSaved();
  const replaced = await reach(one, "open", ({ code }) => !code);
  check("The new key reads the chats.", (await replaced.session.storage.records([chat]))[0]?.data === "kept");
  await replaced.session.storage.write({ chat, id: chat, revision: 2, data: "changed" });

  // The other device notices with its next request, and its copy opens with the new code.
  await there.session.storage.write({ chat, id: crypto.randomUUID(), revision: 1, data: "late" }).then(() => check("The old key is refused.", false), () => {});
  await reach(two, "locked");
  await two.unlockWithCode(first!);
  check("The earlier code opens nothing.", two.error() === "wrongCode");
  await two.unlockWithPasskey();
  check("The earlier passkey opens nothing.", two.error() === "noPasskey");
  await two.unlockWithCode(second!);
  const again = await reach(two, "open");
  check("The new code opens them.", (await again.session.storage.heads())[0]?.data === "changed");
  // Neither did a key leave, nor either code, nor the passkey's secret.
  check(problemsSoFar().join("\n"), !problemsSoFar().length);
}

mount(() => {
  const result = signal("Running");
  void run().then(() => result.set("Passed"), (error) => result.set(`Failed: ${error?.message ?? error}`));
  return <Text>{result()}</Text>;
});
