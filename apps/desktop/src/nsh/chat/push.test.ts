import { signal, Storage } from "nsh";
import { expect, test } from "nsh/test";
import { createAccountStore } from "./account-store";
import type { Features } from "./engine/types";
import { createPush, endPush, keepPushFor, type PushDevice } from "./push";
import { type SealedReply, type ServicePlatform, Unanswered } from "./service/channel";
import type { VaultChats } from "./service/chats";
import { createService, inVault } from "./service/service";
import { serviceTransport } from "./service/transport";

const turn = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A browser with a push service, and what both sides have. */
function browser() {
  const now = { address: undefined as string | undefined, made: 0, refuses: false, calls: [] as string[] };
  /** By the vault: the addresses that our service has, by the names of devices. */
  const kept = new Map<string, string>();
  const device: PushDevice = {
    start: async () => { now.calls.push("start"); if (now.refuses) throw new Error("No push service."); return now.address = `https://push.example/${++now.made}`; },
    current: async () => now.address,
    end: async () => { now.calls.push("end"); now.address = undefined; },
  };
  return { now, kept, device };
}

async function setup({ fresh = true, at = browser(), account = "alice", lost = false } = {}) {
  if (fresh) await Storage.clear();
  const features = signal<Features | undefined>({ push: { web: { key: "key" } } });
  const on = signal<boolean | undefined>(true);
  const service = { lost };
  const push = createPush({
    device: at.device, account, vault: `${account}'s`, features, on,
    transport: {
      // The answer may be lost though it arrived.
      keepPush: async (id, address) => { at.kept.set(`${account} ${id}`, address); if (service.lost) throw new Error("Lost."); },
      forgetPush: async (id) => { at.now.calls.push("forget"); if (service.lost) throw new Error("Lost."); at.kept.delete(`${account} ${id}`); },
    },
  });
  await turn();
  return { push, at, on, features, service };
}
/** Whom the service could reach. */
const reached = ({ now, kept }: ReturnType<typeof browser>) => [...kept].filter(([, address]) => address === now.address).map(([name]) => name.split(" ")[0]);

test("only a press makes an address, and the next start says it again", async () => {
  const { push, at } = await setup();
  expect([at.now.calls, push.active(), await push.mayTell()]).toEqual([[], false, false]);
  await push.start();
  expect([reached(at), push.active(), await push.mayTell()]).toEqual([["alice"], true, true]);
  at.kept.clear();
  const again = await setup({ fresh: false, at });
  expect([reached(at), again.push.active(), at.now.made]).toEqual([["alice"], true, 1]);
});

test("another account on the same device gets no address by itself, and nothing of the one before reaches it", async () => {
  const { push, at } = await setup();
  await push.start();
  // The sign-in changed without signing out. The vault of the next one may be locked.
  await keepPushFor(at.device, "bob");
  expect([at.now.address, reached(at)]).toEqual([undefined, []]);
  const bob = await setup({ fresh: false, at, account: "bob" });
  expect([at.now.made, bob.push.active()]).toEqual([1, false]);
  await bob.push.start();
  expect(reached(at)).toEqual(["bob"]);
  // Nor does a start find it that came before the check.
  await setup({ fresh: false, at });
  expect(reached(at)).toEqual([]);
});

test("who signs out is told of nothing any more, with a locked page and without the service too", async () => {
  const { push, at, service } = await setup();
  await push.start();
  service.lost = true;
  at.now.calls.length = 0;
  await push.leave();
  // In the browser first.
  expect([at.now.calls, reached(at), push.active(), await push.mayTell()]).toEqual([["end", "forget"], [], false, false]);
  await push.start();
  service.lost = false;
  await push.start();
  await endPush(at.device);
  expect([at.now.address, await push.mayTell()]).toEqual([undefined, false]);
});

test("the address ends before the sign-in does", async () => {
  const order: string[] = [];
  const account = { id: "a", name: "A", provider: "redpill" } as const;
  const service = { restore: async () => account, signOut: async () => { order.push("sign-in"); } } as unknown as Parameters<typeof createAccountStore>[0];
  const store = createAccountStore(service, {
    forget: async () => { order.push("chats"); },
    endNotices: async () => { order.push("asked"); await turn(); order.push("address"); },
  });
  await turn();
  await store.signOut();
  expect(order).toEqual(["asked", "chats", "address", "sign-in"]);
});

test("turned off or refused, it ends though the service says nothing, and not before the system was asked", async () => {
  const { push, at } = await setup();
  await push.start();
  for (const known of [undefined, {}]) {
    const next = await setup({ fresh: false, at });
    next.on.set(undefined);
    next.features.set(known);
    await turn();
    if (!known) expect(at.now.address).toBe("https://push.example/1");
    next.on.set(false);
    await turn();
    expect([at.now.address, await push.mayTell()]).toEqual([undefined, false]);
  }
});

test("when nobody knows whether the service has the address, there is none, and the page tells by itself again", async () => {
  const { push, at } = await setup({ lost: true });
  await push.start();
  expect([at.kept.size, reached(at), push.active(), await push.mayTell()]).toEqual([1, [], false, false]);
  at.now.refuses = true;
  await push.start();
  expect([push.active(), await push.mayTell()]).toEqual([false, false]);
});

test("while that is unsure after a start, the page says nothing by itself", async () => {
  const { push, at } = await setup();
  await push.start();
  const again = await setup({ fresh: false, at, lost: true });
  expect([again.push.active(), await again.push.mayTell(), reached(at)]).toEqual([false, true, ["alice"]]);
});

test("a start that hangs does not hold up who signs out: the address ends at once, and all the rest has one limit", async () => {
  const { push, at } = await setup();
  await push.start();
  // The next start says the address again, and our service does not answer.
  await setup({ fresh: false, at });
  const hanging = { keepPush: () => new Promise<void>(() => {}), forgetPush: () => new Promise<void>(() => {}) };
  const again = createPush({ device: at.device, account: "alice", vault: "alice's", features: () => ({ push: { web: { key: "key" } } }), on: () => true, transport: hanging });
  await turn();
  const began = Date.now();
  const left = again.leave();
  await turn();
  expect(at.now.address).toBe(undefined);
  await left;
  expect(Date.now() - began).toBeLessThan(4_500);
  // Nor does a press that hangs at the push service.
  const stuck = { ...at.device, start: () => new Promise<string>(() => {}) };
  const pressed = createPush({ device: stuck, account: "alice", vault: "alice's", features: () => ({ push: { web: { key: "key" } } }), on: () => true, transport: hanging });
  void pressed.start();
  await turn();
  at.now.calls.length = 0;
  void pressed.leave();
  await turn();
  expect(at.now.calls).toEqual(["end"]);
});

test("who switches off is not registered again by a request that is tried once more", async () => {
  const { at, features, on } = await setup();
  const sent: string[] = [];
  let lose = () => {};
  const platform = {
    openChannel: () => ({
      confirm: async () => {},
      async send({ method }) {
        sent.push(method);
        if (method === "PUT") await new Promise((_, reject) => { lose = () => reject(new Unanswered()); });
        return { status: 204, body: new Response("").body! } as SealedReply;
      },
    }),
  } as Pick<ServicePlatform, "openChannel"> as ServicePlatform;
  const fetched = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ instances: [{ url: "https://chat.example", accepting: true }] }))) as unknown as typeof fetch;
  try {
    const service = createService(platform, ["https://chat.example"], "alice");
    const transport = serviceTransport({ service, inVault: inVault(service, Promise.resolve("secret"), () => {}), chats: {} as VaultChats, platform });
    const push = createPush({ device: at.device, account: "alice", vault: "alice's", features, on, transport });
    void push.start();
    await turn();
    expect(sent).toEqual(["PUT"]);
    await push.leave();
    lose();
    await turn();
    expect(sent).toEqual(["PUT", "DELETE"]);
  } finally {
    globalThis.fetch = fetched;
  }
});

test("a start at an instance that offers no notices yet ends nothing, and the page tells by itself there", async () => {
  const { push, at } = await setup();
  await push.start();
  const other = await setup({ fresh: false, at });
  other.features.set({});
  const started = createPush({ device: at.device, account: "alice", vault: "alice's", features: other.features, on: other.on, transport: { keepPush: async () => {}, forgetPush: async () => {} } });
  await turn();
  expect([reached(at), started.active(), await started.mayTell()]).toEqual([["alice"], false, false]);
  const again = await setup({ fresh: false, at });
  expect([again.push.active(), at.now.made]).toEqual([true, 1]);
});
