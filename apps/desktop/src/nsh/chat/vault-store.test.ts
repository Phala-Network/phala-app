// What the start does when the service does not take the sign-in, or somebody signs in to another account.
import { expect, test } from "nsh/test";
import { ChatError } from "./engine/types";
import type { SealedReply, ServicePlatform } from "./service/channel";
import { holdKey, newAccountKey } from "./service/keys";
import { createVaultStore, type VaultDevice } from "./vault-store";

const ADDRESS = "https://chat.example";

/** A device, with a key or without, and a service that takes the sign-in or not. */
async function setup(options: { key: boolean; refusal?: { status: number; kind: string } }) {
  const kept = options.key ? await holdKey(newAccountKey(), { vault: "01941a00-0000-7000-8000-000000000001", version: 1 }) : undefined;
  const lost: string[] = [];
  const { status, kind } = options.refusal ?? { status: 401, kind: "unauthorized" };
  let taken = false;
  /** Whose sign-in the platform has. A request goes out with no other, as service/channel.ts asks. */
  let signedIn = "one";
  let held: Promise<void> | undefined;
  const answer = (status: number, value: object): SealedReply => ({ status, body: new Response(JSON.stringify(value)).body! });
  const platform = {
    openChannel: (_origin, account) => ({
      confirm: async () => {},
      async send() {
        await held;
        if (account !== signedIn) throw new ChatError("unauthorized", "This account is not signed in.");
        return taken ? answer(200, { more: false, vaults: [], sharing: true }) : answer(status, { error: { kind, message: "No." } });
      },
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
  /** Keeps requests under way until the function it returns is called. */
  const hold = () => {
    let go = () => {};
    held = new Promise((resolve) => { go = resolve; });
    return go;
  };
  return { store, settled, lost, hold, take: () => { taken = true; }, signIn: (account: string) => { signedIn = account; }, end: () => { globalThis.fetch = real; } };
}

test("a sign-in that the service refuses is told as that, loses nothing, and another goes on", async () => {
  const fresh = await setup({ key: false });
  expect([await fresh.settled(), fresh.store.sharing()]).toEqual(["expired", undefined]);
  fresh.take();
  fresh.store.retry();
  expect([await fresh.settled(), fresh.store.sharing()]).toEqual(["new", true]);
  fresh.end();

  // With the key the chats can be read, and say themselves that the sign-in has expired.
  const known = await setup({ key: true });
  expect(await known.settled()).toBe("open");
  known.end();
  expect([...fresh.lost, ...known.lost]).toEqual([]);
});

test("an account that the service cannot have chats for is told as that, and not to sign in again", async () => {
  const refusal = { status: 403, kind: "accountUnsupported" };
  const fresh = await setup({ key: false, refusal });
  expect(await fresh.settled()).toBe("unsupported");
  fresh.end();
  const known = await setup({ key: true, refusal });
  expect(await known.settled()).toBe("open");
  known.end();
  expect([...fresh.lost, ...known.lost]).toEqual([]);
});

test("a request under way while somebody signs in to another account takes nothing from the first one", async () => {
  const { store, settled, lost, hold, take, signIn, end } = await setup({ key: true });
  await settled();
  // The other account has no chats, which says nothing of the first one's.
  take();
  const go = hold();
  store.retry();
  await new Promise((resolve) => setTimeout(resolve, 5));
  signIn("two");
  go();
  expect(await settled()).toBe("open");
  expect(lost).toEqual([]);
  end();
});
