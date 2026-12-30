// What the start does when the service does not take the sign-in.
import { expect, test } from "nsh/test";
import type { SealedReply, ServicePlatform } from "./service/channel";
import { holdKey, newAccountKey } from "./service/keys";
import { createVaultStore, type VaultDevice } from "./vault-store";

const ADDRESS = "https://chat.example";

/** A device, with a key or without, and a service that takes the sign-in or not. */
async function setup(options: { key: boolean }) {
  const kept = options.key ? await holdKey(newAccountKey(), { vault: "01941a00-0000-7000-8000-000000000001", version: 1 }) : undefined;
  const lost: string[] = [];
  let taken = false;
  const answer = (status: number, value: object): SealedReply => ({ status, body: new Response(JSON.stringify(value)).body! });
  const platform = {
    openChannel: () => ({
      confirm: async () => {},
      send: async () => taken ? answer(200, { more: false, vaults: [] }) : answer(401, { error: { kind: "unauthorized", message: "No." } }),
    }),
  } as Pick<ServicePlatform, "openChannel"> as ServicePlatform;
  const empty = { getItem: async () => null, setItem: async () => {}, removeItem: async () => {}, keys: async () => [] };
  const device = {
    readKey: async () => kept,
    removeKey: async () => void lost.push("key"),
    forget: async () => void lost.push("all"),
    openCopy: () => empty,
  } as Partial<VaultDevice> as VaultDevice;
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ instances: [{ url: ADDRESS, accepting: true }] }))) as typeof fetch;
  const store = createVaultStore({ account: "one", name: "One", address: ADDRESS, platform, device });
  const settled = async () => {
    for (let tries = 0; store.state().state === "checking" && tries < 200; tries++) await new Promise((resolve) => setTimeout(resolve, 5));
    return store.state().state;
  };
  return { store, settled, lost, take: () => { taken = true; }, end: () => { globalThis.fetch = real; } };
}

test("a sign-in that the service refuses is told as that, loses nothing, and another goes on", async () => {
  const fresh = await setup({ key: false });
  expect(await fresh.settled()).toBe("expired");
  fresh.take();
  fresh.store.retry();
  expect(await fresh.settled()).toBe("new");
  fresh.end();

  // With the key the chats can be read, and say themselves that the sign-in has expired.
  const known = await setup({ key: true });
  expect(await known.settled()).toBe("open");
  known.end();
  expect([...fresh.lost, ...known.lost]).toEqual([]);
});
