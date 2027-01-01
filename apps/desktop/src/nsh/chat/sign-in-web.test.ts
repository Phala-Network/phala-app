import { afterEach, beforeEach, expect, test } from "nsh/test";
import { isUsedUp, payerState, whatIsLeft } from "./account-usage";
import type { ChatStorage } from "./engine/storage";
import type { KeyLeft, TellKeysLeft } from "./account-store";
import { type SignInConfig, webSignIn } from "./sign-in-web";

const at = { client: "test", scope: "chat", authorize: "https://a.example/authorize", token: "https://a.example/token", account: "https://a.example/account" };
const config: SignInConfig = {
  phala: { ...at, resource: "https://a.example", revoke: "https://a.example/revoke" },
  redpill: { ...at, key: "https://a.example/key", balance: "https://a.example/balance" },
};
const held = (id: string) => ({ id, workspace: id, funding: "credits", place: id, key: `sk-${id}` });

const person = { id: "redpill-1", provider: "redpill", name: "Alex" };

let saved: string | undefined;
let ended: string[];
let refuse = false;
/** What the provider answers when it does not have to delete anything. */
let provider: (init?: RequestInit) => Promise<Response>;
const real = { fetch: globalThis.fetch, BroadcastChannel: globalThis.BroadcastChannel, navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator") };
beforeEach(() => {
  ended = [];
  refuse = false;
  provider = async () => Response.json({ balance_usd: 3 });
  saved = JSON.stringify({ kept: { person, held: [held("1"), held("2")], paying: "1" }, dropped: [] });
  const locks = { request: async (...all: unknown[]) => (all.at(-1) as () => unknown)() };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks } });
  const tabs = new Set<EventTarget>();
  globalThis.BroadcastChannel = class extends EventTarget {
    constructor() { super(); tabs.add(this); }
    postMessage() { for (const tab of tabs) if (tab !== this) tab.dispatchEvent(new Event("message")); }
  } as unknown as typeof BroadcastChannel;
  globalThis.fetch = (async (_: unknown, init?: RequestInit) => {
    if (init?.method === "DELETE") {
      if (refuse) return new Response(null, { status: 503 });
      ended.push(new Headers(init.headers).get("authorization") ?? "");
    }
    return provider(init);
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = real.fetch;
  globalThis.BroadcastChannel = real.BroadcastChannel;
  if (real.navigator) Object.defineProperty(globalThis, "navigator", real.navigator);
});

const storage = { readBlob: async () => saved, writeBlob: async (_: string, __: string, text: string) => { saved = text; }, removeBlob: async () => { saved = undefined; } } as unknown as ChatStorage;
const start = () => webSignIn(config, new URL("https://chat.example/"), Promise.resolve(storage));
/** What is told of the keys that could not be ended. */
const left = async (end: (tell: TellKeysLeft) => Promise<void>) => {
  const told: KeyLeft[] = [];
  await end((keys) => told.push(...keys));
  return told;
};
/** Lets the time pass that a reply can take at most. */
const later = () => {
  const state = JSON.parse(saved!);
  for (const one of state.dropped) one.after -= 31 * 60_000;
  saved = JSON.stringify(state);
};

test("the key of a removed way to pay ends at once, but one that has just paid only when no reply can be using it", async () => {
  const service = start();
  await service.restore();
  const { use, remove, end } = service.payers!;
  expect((await remove("1")).payers).toHaveLength(2);
  expect((await remove("2")).payers.map(({ id }) => id)).toEqual(["1"]);
  expect(await left(end)).toEqual([]);
  expect(ended).toEqual(["Bearer sk-2"]);

  saved = JSON.stringify({ kept: { person, held: [held("1"), held("2")], paying: "1" }, dropped: [] });
  await service.restore();
  await use("2");
  await remove("1");
  await left(end);
  expect(ended).toHaveLength(1);
  later();
  await left(end);
  expect(ended).toEqual(["Bearer sk-2", "Bearer sk-1"]);
});

test("a key that the provider could not delete is told once, and tried again", async () => {
  const service = start();
  await service.restore();
  await service.payers!.remove("2");
  refuse = true;
  expect(await left(service.payers!.end)).toEqual([{ provider: "redpill", account: "Alex" }]);
  expect(await left(start().payers!.end)).toEqual([]);
  refuse = false;
  await left(start().payers!.end);
  expect(ended).toEqual(["Bearer sk-2"]);
  refuse = true;
  expect(await left(service.signOut)).toEqual([{ provider: "redpill", account: "Alex" }]);
  expect(await start().restore()).toBeUndefined();
});

test("each account whose key could not be ended is named once, but one from an older version cannot be", async () => {
  const dropped = [{ provider: "redpill", account: "Sam", key: "sk-3", after: Date.now() + 60_000 }, { provider: "redpill", key: "sk-4", after: 0 }];
  saved = JSON.stringify({ kept: { person, held: [held("1"), held("2")], paying: "1" }, dropped });
  const service = start();
  await service.restore();
  refuse = true;
  expect(await left(service.signOut)).toEqual([{ provider: "redpill", account: "Sam" }, { provider: "redpill", account: undefined }, { provider: "redpill", account: "Alex" }]);
});

test("the way to pay that is chosen holds for the next message, and after a new start", async () => {
  const service = start();
  await service.restore();
  expect((await service.credential("redpill-1")).token).toBe("sk-1");
  await service.payers!.use("2");
  expect((await service.credential("redpill-1")).token).toBe("sk-2");
  expect((await start().restore())?.paying).toBe("2");
});

test("what the provider does not say is left out", async () => {
  const service = start();
  await service.restore();
  const account = await service.payers!.refresh();
  expect(account?.payers[0]).toMatchObject({ balance: { amount: 3, currency: "USD" } });
  expect(account?.payers[0]?.plan).toBeUndefined();
  expect(account?.payers[0]?.withoutPlan).toBeUndefined();
});

test("denied billing stays hidden, while unknown permission keeps the provider link", async () => {
  const service = start();
  await service.restore();
  const read = async (response: Response) => {
    provider = async () => response.clone();
    return (await service.payers?.refresh())?.payers[0];
  };
  expect((await read(Response.json({ balance_usd: 3 })))?.withoutBilling).toBeUndefined();
  expect(await read(Response.json({ balance_usd: 3, can_top_up: false }))).toMatchObject({ withoutBilling: true, balance: { amount: 3 } });
  for (const error of [{ error: "billing_permission_required" }, { detail: { error: "billing_permission_required" } }]) {
    expect((await read(Response.json(error, { status: 403 })))?.withoutBilling).toBe(true);
  }
  await read(Response.json({ organization_slug: "studio" }));
  const failed = await read(Response.json({ error: "account_unavailable" }, { status: 403 }));
  expect(failed?.withoutBilling).toBeUndefined();
  expect(failed).toMatchObject({ failed: true, billingSlug: "studio" });
  expect(await read(new Response(null, { status: 503 }))).toMatchObject({ failed: true, billingSlug: "studio" });
  expect((await read(Response.json({ can_top_up: true })))?.withoutBilling).toBeUndefined();
});

test("a missing or invalid percentage says nothing about plan ownership", async () => {
  saved = JSON.stringify({ kept: { person, held: [held("1"), { ...held("2"), funding: "subscription" }], paying: "2" }, dropped: [] });
  const service = start();
  await service.restore();
  const read = async (data: object) => {
    provider = async () => Response.json(data);
    const account = await service.payers?.refresh();
    if (!account?.payers[1]) throw new Error("Missing plan payer");
    expect(account.payers.map(({ withoutPlan }) => withoutPlan)).toEqual([undefined, undefined]);
    return account.payers[1];
  };
  for (const used_percent of [null, -1, 101, 9.5, "25"]) {
    expect((await read({ used_percent })).plan?.usedPercent).toBeUndefined();
  }
  for (const used_percent of [0, 100]) expect((await read({ used_percent })).plan?.usedPercent).toBe(used_percent);
  const resets_at = "2027-01-04T00:00:00Z";
  expect((await read({ resets_at })).plan?.resetsAt?.toISOString()).toBe("2027-01-04T00:00:00.000Z");
});

test("an inactive subscription has no figures in the menu or used-up prompt", async () => {
  saved = JSON.stringify({ kept: { person, held: [{ ...held("1"), funding: "subscription" }], paying: "1" }, dropped: [] });
  provider = async () => Response.json({ subscription_inactive: true, used_percent: 100, resets_at: "2027-01-04T00:00:00Z", overflow_to_credits: true });
  const service = start();
  await service.restore();
  const inactive = (await service.payers?.refresh())?.payers[0];
  if (!inactive) throw new Error("Missing payer");
  expect([inactive.plan?.inactive, inactive.plan?.overflows, whatIsLeft(inactive), payerState(inactive), isUsedUp(inactive)])
    .toEqual([true, undefined, undefined, "", false]);
});

test("a slow alternate payer does not delay the selected one or overwrite a newer read", async () => {
  const service = start();
  await service.restore();
  let finish: (response: Response) => void = () => {};
  const slow = new Promise<Response>((resolve) => { finish = resolve; });
  provider = async (init) => new Headers(init?.headers).get("authorization") === "Bearer sk-1" ? Response.json({ balance_usd: 4 }) : slow;
  let ready = () => {};
  const first = new Promise<void>((resolve) => { ready = resolve; });
  const old = service.payers?.refresh((account) => {
    if (account?.payers[0]?.balance?.amount === 4 && account.payers[1]?.reading) ready();
  });
  await first;
  provider = async () => Response.json({ balance_usd: 8 });
  await service.payers?.refresh();
  finish(new Response(null, { status: 503 }));
  expect((await old)?.payers.map((payer) => payer.balance?.amount)).toEqual([8, 8]);
});

test("a read in flight cannot follow another member or a replacement key into the same workspace", async () => {
  for (const replacement of [{ user: "redpill-2", key: "new" }, { user: person.id, key: "replacement" }]) {
    saved = JSON.stringify({ kept: { person, held: [held("1")], paying: "1" }, dropped: [] });
    const service = start();
    await service.restore();
    let finish = () => {};
    provider = () => new Promise((resolve) => { finish = () => resolve(Response.json({ balance_usd: 999 })); });
    const old = service.payers?.refresh();
    const reads: string[] = [];
    provider = async (init) => {
      reads.push(new Headers(init?.headers).get("authorization") ?? "");
      return Response.json({ balance_usd: 17 });
    };
    saved = JSON.stringify({ kept: { person: { ...person, id: replacement.user }, held: [{ ...held("1"), key: replacement.key }], paying: "1" }, dropped: [] });
    const other = start();
    const nextUpdate = () => new Promise<void>((resolve) => {
      const stop = service.onChange?.((account) => {
        if (account?.payers[0]?.reading) return;
        stop?.();
        resolve();
      });
    });
    const changed = nextUpdate();
    await other.payers?.use("1");
    await changed;
    finish();
    expect((await old)?.payers[0]?.balance?.amount).toBe(17);
    const again = nextUpdate();
    await other.payers?.use("1");
    await again;
    expect(reads).toEqual(["Bearer " + replacement.key]);
  }
});

test("the Balance of a Phala account has no amount, as Phala says only a part of it", async () => {
  saved = JSON.stringify({ kept: { person: { ...person, provider: "phala" }, held: [held("1"), { ...held("2"), funding: "subscription" }], paying: "1" }, dropped: [] });
  provider = async () => Response.json({ credits: { balance: "0" }, plan_name: "Pro", used_percent: 62 });
  const service = start();
  await service.restore();
  const account = await service.payers!.refresh();
  expect(account?.payers.map(({ balance, plan }) => [balance, plan?.usedPercent])).toEqual([[undefined, undefined], [undefined, 62]]);
});

test("the Balance of a Phala account has no amount, as Phala says only a part of it", async () => {
  saved = JSON.stringify({ kept: { person: { ...person, provider: "phala" }, held: [held("1"), { ...held("2"), funding: "subscription" }], paying: "1" }, dropped: [] });
  provider = async () => Response.json({ credits: { balance: "0" }, plan_name: "Pro", used_percent: 62 });
  const service = start();
  await service.restore();
  const account = await service.payers!.refresh();
  expect(account?.payers.map(({ balance, plan }) => [balance, plan?.usedPercent])).toEqual([[undefined, undefined], [undefined, 62]]);
});

test("another tab has every change at once, also while the provider does not answer", async () => {
  const [here, there] = [start(), start()];
  const seen: (string | undefined)[] = [];
  const settled = () => new Promise((resolve) => setTimeout(resolve, 5));
  there.onChange!((account) => seen.push(account && `${account.paying} of ${account.payers.map(({ id }) => id)}`));
  await Promise.all([here.restore(), there.restore()]);
  provider = () => new Promise(() => {});
  void there.payers!.refresh();

  await here.payers!.use("2");
  await settled();
  expect((await there.credential("redpill-1")).token).toBe("sk-2");
  await here.payers!.remove("1");
  await settled();
  expect(seen).toEqual(["2 of 1,2", "2 of 2"]);
  provider = async () => Response.json({});
  await left(here.signOut);
  await settled();
  expect(seen.at(-1)).toBeUndefined();
  await expect(there.credential("redpill-1")).rejects.toThrow();
});

test("no request to a provider waits without an end", async () => {
  const limited: boolean[] = [];
  provider = async (init) => { limited.push(Boolean(init?.signal)); return Response.json({}); };
  const service = start();
  await service.restore();
  await service.payers!.refresh();
  expect(limited).toEqual([true, true]);
});

test("two ways to pay that have one key keep it as long as one of them is there", async () => {
  const same = { ...held("3"), key: "sk-2" };
  saved = JSON.stringify({ kept: { person, held: [held("1"), held("2"), same], paying: "1" }, dropped: [] });
  const service = start();
  await service.restore();
  await service.payers!.remove("3");
  await left(service.payers!.end);
  expect(ended).toEqual([]);
  await service.payers!.remove("2");
  await left(service.payers!.end);
  expect(ended).toEqual(["Bearer sk-2"]);
});

test("a key that is in use is never ended, and a refusal does not say that a key is gone", async () => {
  const dropped = (provider: string, key: string) => ({ provider, key, after: 0 });
  saved = JSON.stringify({ kept: { person, held: [held("1"), held("2")], paying: "1" }, dropped: [dropped("redpill", "sk-2"), dropped("redpill", "sk-3"), dropped("phala", "sk-4")] });
  const service = start();
  await service.restore();
  await service.payers!.use("2");
  provider = async (init) => new Response(null, { status: init?.method === "DELETE" ? 204 : 401 });
  expect(await left(service.payers!.end)).toEqual([{ provider: "phala" }]);
  expect(ended).toEqual(["Bearer sk-3"]);
  refuse = true;
  expect(await left(service.signOut)).toEqual([{ provider: "phala" }, { provider: "redpill", account: "Alex" }]);
});

test("a page that goes away while it signs out leaves the keys to the next start, which tells whose are left", async () => {
  const service = start();
  await service.restore();
  let asked = () => {};
  const reached = new Promise<void>((resolve) => { asked = resolve; });
  provider = () => { asked(); return new Promise(() => {}); };
  void service.signOut(() => {});
  await reached;
  const again = start();
  expect(await again.restore()).toBeUndefined();
  refuse = true;
  let kept: string | undefined;
  await again.payers!.end((keys) => { kept = saved; expect(keys).toEqual([{ provider: "redpill", account: "Alex" }]); });
  // The name was still there while it was told.
  expect(kept).toContain("Alex");
  // Nobody is signed in who could sign out later, so nothing stays.
  expect(saved).toBeUndefined();
});

test("a key that another tab uses again is not forgotten by the sign-out before", async () => {
  const service = start();
  await service.restore();
  const state = JSON.parse(saved!);
  const { request } = navigator.locks as unknown as { request: (...all: unknown[]) => Promise<unknown> };
  (navigator.locks as unknown as { request: unknown }).request = async (...all: unknown[]) => {
    // The other tab got the first key again before the keys are ended.
    if (all[0] === "chat.keys") saved = JSON.stringify({ kept: { ...state.kept, held: [held("1")] }, dropped: JSON.parse(saved!).dropped.slice(1) });
    return request(...all);
  };
  provider = async () => {
    // And gives it up while the second one ends.
    saved = JSON.stringify({ dropped: [...JSON.parse(saved!).dropped, { provider: "redpill", account: "Alex", key: "sk-1", after: 0 }] });
    return Response.json({});
  };
  expect(await left(service.signOut)).toEqual([]);
  expect(ended).toEqual(["Bearer sk-2"]);
  expect(JSON.parse(saved!).dropped.map(({ key }: { key: string }) => key)).toEqual(["sk-1"]);
});

test("on a device without room, or with what it kept damaged, signing out still takes the keys away", async () => {
  const service = webSignIn(config, new URL("https://chat.example/"), Promise.resolve({ ...storage, writeBlob: () => Promise.reject(new DOMException("No room.", "QuotaExceededError")) }));
  await service.restore();
  expect(await left(service.signOut)).toEqual([]);
  expect([saved, ended]).toEqual([undefined, ["Bearer sk-1", "Bearer sk-2"]]);
  saved = "{";
  await left(start().signOut);
  expect(saved).toBeUndefined();
});

test("one can sign in only where the page is registered", async () => {
  const page = new URL("https://chat.example/");
  const service = webSignIn({ redpill: config.redpill }, page, Promise.resolve(storage));
  expect(service.providers).toEqual(["redpill"]);
  await expect(service.signIn("phala", new AbortController().signal, async () => undefined)).rejects.toThrow("no sign-in at phala");
  expect(webSignIn(config, page, Promise.resolve(storage)).providers).toEqual(["phala", "redpill"]);
});

test("RedPill replaces the lost exchange with another, and reopens a saved pair before activation", async () => {
  let swaps = 0;
  let reads = 0;
  const redpill = { ...config.redpill, shortTokens: true };
  const open = () => webSignIn({ redpill }, new URL("https://chat.example/"), Promise.resolve({
    ...storage, readBlob: async () => { reads++; return saved; },
  }));
  let prior = 0;
  let activated = false;
  globalThis.fetch = async (url, init) => {
    const bearer = new Headers(init?.headers).get("authorization");
    if (String(url) === redpill.key + "/exchange" && bearer === "Bearer sk-1") {
      if (++swaps === 1) throw new TypeError("lost");
      prior = reads;
      return Response.json({ access_token: "second", refresh_token: "renew", expires_in: 3600, token_type: "Bearer" });
    }
    if (String(url) === redpill.key + "/activate" && bearer === "Bearer second") {
      activated = prior < reads && Boolean(saved?.includes("renew") && saved.includes("sk-1"));
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 401 });
  };
  const first = open();
  await first.restore();
  expect((await first.credential(person.id)).token).toBe("sk-1");
  const next = open();
  await next.restore();
  expect((await next.credential(person.id)).token).toBe("second");
  expect(swaps).toBe(2);
  expect(activated).toBe(true);
  expect(saved?.includes("sk-1")).toBe(false);
});

test("neither issuer gets proof if a successful write reads back as the old key", async () => {
  for (const provider of ["phala", "redpill"] as const) {
    const id = provider + "-1";
    const original = JSON.stringify({ kept: { person: { ...person, id, provider }, held: [held("1")], paying: "1" }, dropped: [] });
    const service = webSignIn({ [provider]: { ...config[provider], shortTokens: true } }, new URL("https://chat.example/"), Promise.resolve({
      ...storage, readBlob: async () => original,
    }));
    let requests = 0;
    globalThis.fetch = async () => {
      requests++;
      return Response.json({ access_token: "access", refresh_token: "refresh", expires_in: 3600, token_type: "Bearer" });
    };
    await service.restore();
    expect((await service.credential(id)).token).toBe("sk-1");
    expect(requests).toBe(1);
    expect(saved?.includes("sk-1")).toBe(true);
  }
});

test("a new RedPill key is not activated as a legacy key when the exchange answer is lost", async () => {
  const redpill = { ...config.redpill, shortTokens: true };
  const pending = { ...held("1"), unconfirmed: true };
  saved = JSON.stringify({ kept: { person, held: [pending], paying: "1" }, dropped: [] });
  const service = webSignIn({ redpill }, new URL("https://chat.example/"), Promise.resolve(storage));
  const calls: string[] = [];
  globalThis.fetch = async (url, init) => {
    const key = new Headers(init?.headers).get("authorization");
    calls.push(String(url).slice(redpill.key.length) + " " + key);
    if (calls.length === 1) throw new TypeError("offline");
    if (calls.length === 2) return Response.json({ access_token: "new", refresh_token: "renew", expires_in: 3600, token_type: "Bearer" });
    return new Response(null, { status: 204 });
  };
  await service.restore();
  expect((await service.credential(person.id)).token).toBe("sk-1");
  const next = webSignIn({ redpill }, new URL("https://chat.example/"), Promise.resolve(storage));
  await next.restore();
  expect((await next.credential(person.id)).token).toBe("new");
  expect(calls).toEqual(["/exchange Bearer sk-1", "/exchange Bearer sk-1", "/activate Bearer new"]);
});

for (const [status, error] of [[404, "not_available"], [403, "device_disabled"]] as const) {
  test("RedPill exchange " + status + " leaves an unconfirmed key usable without activating it", async () => {
    saved = JSON.stringify({ kept: { person, held: [{ ...held("1"), unconfirmed: true }], paying: "1" }, dropped: [] });
    const redpill = { ...config.redpill, shortTokens: true };
    const calls: string[] = [];
    globalThis.fetch = async url => {
      calls.push(String(url));
      return Response.json({ detail: { error } }, { status });
    };
    const service = webSignIn({ redpill }, new URL("https://chat.example/"), Promise.resolve(storage));
    await service.restore();
    expect((await service.credential(person.id)).token).toBe("sk-1");
    expect(calls).toEqual([redpill.key + "/exchange"]);
  });
}

test("a full device can use the old key without sending proof", async () => {
  for (const provider of ["phala", "redpill"] as const) {
    const id = provider + "-1";
    saved = JSON.stringify({ kept: { person: { ...person, provider, id }, held: [held("1")], paying: "1" }, dropped: [] });
    const service = webSignIn({ [provider]: { ...config[provider], shortTokens: true } }, new URL("https://chat.example/"), Promise.resolve({
      ...storage, writeBlob: async () => { throw new DOMException("full", "QuotaExceededError"); },
    }));
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return Response.json({ access_token: "a", refresh_token: "r", expires_in: 3600, token_type: "Bearer" });
    };
    await service.restore();
    expect((await service.credential(id)).token).toBe("sk-1");
    expect(calls).toBe(1);
  }
});

test("sign-out stops retrying a dead raw key", async () => {
  for (const provider of ["phala", "redpill"] as const) {
    saved = JSON.stringify({ kept: { person: { ...person, provider }, held: [held("1")], paying: "1" }, dropped: [] });
    const service = webSignIn({ [provider]: { ...config[provider], shortTokens: true } }, new URL("https://chat.example/"), Promise.resolve(storage));
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return provider === "phala" ? Response.json({ error: "unsupported_token_type" }, { status: 400 })
        : Response.json({ detail: { error: "device_unavailable" } }, { status: 401 });
    };
    await service.restore();
    expect(await left(service.signOut)).toEqual([]);
    await service.payers?.end(() => {});
    expect(calls).toBe(1);
    expect(saved).toBeUndefined();
  }
});

test("two tabs share the final short token without a renewal loop", async () => {
  const phala = { ...config.phala, shortTokens: true };
  const id = "phala-1";
  const pair = { access: "old", refresh: "refresh", received: 0, expires: 3600_000 };
  saved = JSON.stringify({ kept: { person: { ...person, id, provider: "phala" }, held: [{ ...held("1"), key: pair.access, pair }], paying: "1" }, dropped: [] });
  let calls = 0;
  globalThis.fetch = async url => {
    if (url !== phala.token) return Response.json({});
    if (++calls > 3) return Response.json({ error: "slow_down" }, { status: 429 });
    return Response.json({ access_token: "final" + calls, refresh_token: "last" + calls, expires_in: 1500, token_type: "Bearer" });
  };
  const open = () => webSignIn({ phala }, new URL("https://chat.example/"), Promise.resolve(storage));
  const a = open(), b = open();
  await a.restore();
  await b.restore();
  a.onChange?.(() => {});
  b.onChange?.(() => {});
  expect((await a.credential(id)).token).toBe("final1");
  await new Promise(resolve => setTimeout(resolve, 5));
  expect((await b.credential(id)).token).toBe("final1");
  expect(calls).toBe(1);
});

test("a refused token during a pause keeps both ways to pay that share it", async () => {
  const now = Date.now();
  const pair = { access: "current", refresh: "next", received: now, expires: now + 3600_000 };
  const retry = { at: now + 60_000, delay: 60_000, disabled: false };
  const both = ["1", "2"].map(id => ({ ...held(id), key: pair.access, pair, retry }));
  saved = JSON.stringify({ kept: { person, held: both, paying: "1" }, dropped: [] });
  const service = webSignIn({ redpill: { ...config.redpill, shortTokens: true } }, new URL("https://chat.example/"), Promise.resolve(storage));
  await service.restore();
  await expect(service.credential(person.id, pair.access)).rejects.toThrow("renew");
  expect((await service.restore())?.payers.map(({ id }) => id)).toEqual(["1", "2"]);
  await expect(service.credential(person.id)).rejects.toThrow("renew");
});
