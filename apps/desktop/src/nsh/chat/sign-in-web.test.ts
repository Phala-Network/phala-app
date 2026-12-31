import { afterEach, beforeEach, expect, test } from "nsh/test";
import type { ChatStorage } from "./engine/storage";
import { type SignInConfig, webSignIn } from "./sign-in-web";

const at = { client: "test", scope: "chat", authorize: "https://a.example/authorize", token: "https://a.example/token", account: "https://a.example/account" };
const config: SignInConfig = {
  phala: { ...at, resource: "https://a.example", revoke: "https://a.example/revoke" },
  redpill: { ...at, key: "https://a.example/key", balance: "https://a.example/balance" },
};
const held = (id: string) => ({ id, workspace: id, funding: "credits", place: id, key: `sk-${id}` });

let saved: string;
let ended: string[];
let refuse = false;
const real = { fetch: globalThis.fetch, navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator") };
beforeEach(() => {
  ended = [];
  refuse = false;
  saved = JSON.stringify({ kept: { person: { id: "redpill-1", provider: "redpill", name: "Alex" }, held: [held("1"), held("2")], paying: "1" }, dropped: [] });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: (_: string, task: () => unknown) => task() } } });
  globalThis.fetch = (async (_: unknown, init?: RequestInit) => {
    if (init?.method === "DELETE") {
      if (refuse) return new Response(null, { status: 503 });
      ended.push(new Headers(init.headers).get("authorization") ?? "");
    }
    return Response.json({ balance_usd: 3 });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = real.fetch;
  if (real.navigator) Object.defineProperty(globalThis, "navigator", real.navigator);
});

const storage = { readBlob: async () => saved, writeBlob: async (_: string, __: string, text: string) => { saved = text; } } as unknown as ChatStorage;
const start = () => webSignIn(config, new URL("https://chat.example/"), Promise.resolve(storage));
const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
/** Lets the time pass that a reply can take at most. */
const later = () => {
  const state = JSON.parse(saved);
  for (const one of state.dropped) one.after -= 31 * 60_000;
  saved = JSON.stringify(state);
};

test("the key of a removed way to pay ends when no reply can be using it, and one that pays is not removed", async () => {
  const service = start();
  await service.restore();
  expect((await service.payers!.remove("1")).payers).toHaveLength(2);
  expect((await service.payers!.remove("2")).payers.map(({ id }) => id)).toEqual(["1"]);
  await start().restore();
  await settled();
  expect(ended).toEqual([]);

  later();
  refuse = true;
  await start().restore();
  await settled();
  refuse = false;
  // What the provider did not delete is tried again.
  await start().restore();
  await settled();
  expect(ended).toEqual(["Bearer sk-2"]);
  await start().restore();
  await settled();
  expect(ended).toHaveLength(1);
});

test("the way to pay that is chosen holds for the next message, and after a new start", async () => {
  const service = start();
  await service.restore();
  expect(service.credential("redpill-1").token).toBe("sk-1");
  await service.payers!.use("2");
  expect(service.credential("redpill-1").token).toBe("sk-2");
  expect((await start().restore())?.paying).toBe("2");
});

test("what the provider does not say is left out", async () => {
  const service = start();
  await service.restore();
  const account = await service.payers!.refresh();
  expect(account?.payers[0]).toMatchObject({ balance: { amount: 3, currency: "USD" } });
  expect(account?.payers[0]?.plan).toBeUndefined();
});
