import { expect, test } from "nsh/test";
import type { AccountBalance } from "../../shared/contracts";
import { ServiceError } from "../../shared/lib/error-message";
import { type Account, createAccountStore, PAGE_GONE } from "./account-store";
import type { SealedValues } from "./device-native";
import { nativeSignIn } from "./sign-in-native";

type Api = Parameters<typeof nativeSignIn>[0];

/** RedPill with a plan and two workspaces, and the native side that keeps the keys. */
function device(changed: Partial<Api> = {}) {
  const saved = new Map<string, string>();
  const files: SealedValues = {
    open: async () => ({ state: "ready", items: [...saved] }),
    set: async (_, key, text) => void saved.set(key, text),
    remove: async (_, key) => saved.delete(key),
    clear: async () => saved.clear(),
  };
  /** `making` goes on while the key is made, and `inUse` while the page does not know yet that it is. */
  const state = { user: "1", held: [] as string[], cancelled: 0, making: async () => {}, inUse: async () => {} };
  let given = "";
  const api = {
    beginAccountLogin: async () => ({ id: "login", url: "", userCode: null }),
    pollAccountLogin: async () => ({
      auth: { kind: "oauth", accountId: state.user, accountName: "Alex", scope: { organizationSlug: "alex" } },
      workspaces: [{ id: 1, name: "Default", isDefault: true }, { id: 2, name: "Studio", isDefault: false }],
    }),
    cancel: async () => { state.cancelled++; given = "cancelled"; },
    endKeys: async () => [],
    signOut: async () => { state.held = []; return []; },
    getAccountBalance: async () => ({ usedPercent: 0 }),
    finish: async ({ payer, account }: { payer: string; account: string }) => {
      given = "";
      await state.making();
      if (given === "cancelled") return false;
      state.held = [payer, ...account === "redpill-1" ? state.held.filter((id) => id !== payer) : []];
      await state.inUse();
      return true;
    },
    payers: async () => state.held,
    usePayer: async (id: string) => { state.held = [id, ...state.held.filter((other) => other !== id)]; },
    removePayer: async (id: string) => { state.held = state.held.filter((other) => other !== id); },
    balance: async () => ({ balanceUsd: "12.40", planName: "Pro", usedPercent: 62, resetsAt: "2027-01-04T00:00:00Z" }),
    answerLost: (error: unknown) => error instanceof ServiceError && error.code?.code === "accountAnswerLost",
    ...changed,
  } as unknown as Api;
  return { state, start: (offered?: Parameters<typeof nativeSignIn>[2]) => nativeSignIn(api, files, offered) };
}
const { signal } = new AbortController();
const ways = (account?: Account) => account?.payers.map(({ id }) => id);

test("ways to pay are added, switched and removed, and a new start has them as the keys are", async () => {
  const { state, start } = device();
  const service = start();
  await service.signIn("redpill", signal, async () => "2/subscription");
  const offered: string[][] = [];
  const both = await service.signIn("redpill", signal, async (options) => { offered.push(options.map(({ id }) => id)); return "1/credits"; }, {});
  expect(offered).toEqual([["1/subscription", "1/credits", "2/credits"]]);
  expect(ways(both)).toEqual(["2/subscription", "1/credits"]);
  expect(both?.paying).toBe("1/credits");
  // Choosing nothing changes nothing, and makes no key.
  expect(await service.signIn("redpill", signal, async () => undefined, {})).toBeUndefined();
  expect(state.cancelled).toBe(1);

  expect((await service.payers!.use("2/subscription")).paying).toBe("2/subscription");
  const read = await service.payers!.refresh();
  expect(read?.payers[0]).toMatchObject({ plan: { name: "Pro", usedPercent: 62 }, balance: { amount: 12.4 } });
  expect(read?.payers[1]?.plan).toBeUndefined();
  // The app ended before it could write down what the keys had become.
  state.held = ["1/credits", "2/subscription"];
  expect((await start().restore())?.paying).toBe("1/credits");
  const again = start();
  await again.restore();
  await again.payers!.remove("2/subscription");
  expect(ways(await start().restore())).toEqual(["1/credits"]);
});

test("workspaces of Phala without a slug keep their own keys, and have no billing page", async () => {
  const workspaces = [{ workspace: "Research", workspaceSlug: "research" }, { workspace: "research" }, { workspace: "research" }];
  let begun = 0;
  const opened: unknown[] = [];
  const { state, start } = device({
    beginAccountLogin: async () => ({ id: `login-${++begun}`, url: "", userCode: null }),
    pollAccountLogin: async () => ({ auth: { kind: "oauth", accountId: "1", scope: { organization: null, workspaceId: null, ...workspaces[begun - 1]! }, funding: "credits" }, workspaces: [] }),
    finish: async ({ payer }) => { state.held = [payer, ...state.held.filter((id) => id !== payer)]; return true; },
    openTopUp: async (_, place) => void opened.push(place),
  });
  const service = start();
  let account: Account | undefined;
  for (const _ of workspaces) account = await service.signIn("phala", signal, async () => undefined, {});
  expect(new Set(state.held).size).toBe(3);
  expect(ways(account)?.length).toBe(3);
  // What Phala says of the money is only a part of it.
  expect((await service.payers!.refresh())?.payers.map(({ balance }) => balance)).toEqual([undefined, undefined, undefined]);
  const billed = (of?: Account) => of?.payers.map(({ withoutBilling }) => !withoutBilling);
  expect([billed(account), billed(await start().restore())]).toEqual([[true, false, false], [true, false, false]]);
  await service.openBilling();
  await service.payers!.use("research/credits");
  await service.openBilling();
  expect(opened).toEqual(["research"]);
  expect(account?.payers.map(({ since }) => since !== undefined)).toEqual([false, true, true]);
});

test("where new users have RedPill alone, who is signed in with Phala stays so and can sign in again", async () => {
  const { start } = device();
  expect(start().providers).toEqual(["phala", "redpill"]);
  await start().signIn("phala", signal, async () => undefined);
  // The next version of the app.
  const service = start(["redpill"]);
  expect(service.providers).toEqual(["redpill"]);
  const account = await service.restore();
  expect(account).toMatchObject({ id: "phala-1", provider: "phala" });
  expect(ways(account)).toHaveLength(1);
  expect(service.providers).toEqual(["phala", "redpill"]);
  expect((await service.signIn("phala", signal, async () => undefined))?.id).toBe("phala-1");
  await service.signOut(() => {});
  expect(service.providers).toEqual(["redpill"]);
});

test("another person who signs in while adding gets nothing of the one before", async () => {
  const { state, start } = device();
  const service = start();
  await service.signIn("redpill", signal, async () => "1/credits");
  state.user = "2";
  const next = await service.signIn("redpill", signal, async () => "2/credits", {});
  expect(next?.id).toBe("redpill-2");
  expect(ways(next)).toEqual(["2/credits"]);
});

test("the sign-in ends also when the device cannot delete what it kept of it, and that is told", async () => {
  let ended = 0;
  const files = { clear: async () => { throw new Error("The file is in use."); } } as Partial<SealedValues> as SealedValues;
  const left = [{ provider: "redpill", account: "Alex" }] as const;
  const api = { signOut: async () => { ended++; return [...left]; } } as Partial<Api> as Api;
  const told: unknown[] = [];
  await expect(nativeSignIn(api, files).signOut((keys) => told.push(...keys))).rejects.toThrow("in use");
  // So is the key that may still work.
  expect([ended, told]).toEqual([1, left]);
});

test("cancelling while a key is made changes nothing, and where it comes too late the page shows what pays", async () => {
  const { state, start } = device();
  const service = start();
  await service.signIn("redpill", signal, async () => "1/credits");
  const store = createAccountStore(service, { forget: async () => {} });
  const settled = () => new Promise((resolve) => setTimeout(resolve, 5));
  await settled();

  state.user = "2";
  state.making = async () => { store.cancel(); };
  const adding = store.signIn("redpill", {});
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  // The question comes first.
  store.choosing()?.answer("2/credits");
  expect(await adding).toBe(false);
  expect(store.account()?.id).toBe("redpill-1");
  expect(state.held).toEqual(["1/credits"]);

  state.making = async () => {};
  state.inUse = async () => { store.cancel(); };
  const late = store.signIn("redpill", {});
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  store.choosing()?.answer("2/credits");
  expect(await late).toBe(true);
  expect(store.account()).toMatchObject({ id: "redpill-2", paying: "2/credits" });
  expect(state.held).toEqual(["2/credits"]);
});

test("a key that still comes after the cancel is there before the clean-up looks for it", async () => {
  const happened: string[] = [];
  const { start } = device({
    pollAccountLogin: async () => null,
    // Only the first call has something to wait for.
    cancel: async () => {
      if (happened.push("cancel") > 1) return;
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      happened.push("key");
    },
    endKeys: async () => { happened.push("clean-up"); return []; },
  });
  const store = createAccountStore(start(), { forget: async () => {} });
  await new Promise((resolve) => setTimeout(resolve, 5));
  happened.length = 0;
  const signingIn = store.signIn("phala");
  await new Promise((resolve) => setTimeout(resolve, 50));
  store.cancel();
  expect(await signingIn).toBe(false);
  expect(happened.filter((one) => one !== "cancel")).toEqual(["key", "clean-up"]);
});

test("a sign-in whose answer was lost says that a key is left, and one that expired or was cancelled does not", async () => {
  const failing = async (code: "accountAnswerLost" | "accountExpired", cancelled = false) => {
    const { state, start } = device({ pollAccountLogin: async () => {
      if (cancelled) store.cancel();
      throw new ServiceError("English", { code });
    } });
    const store = createAccountStore(start(), { forget: async () => {} });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await store.signIn("phala")).toBe(false);
    expect([store.waiting(), state.cancelled]).toEqual([undefined, 1]);
    return store.error();
  };
  expect(await failing("accountAnswerLost")).toBe("signIn.answerLost");
  expect(await failing("accountExpired")).toBe("signIn.failed");
  expect(await failing("accountAnswerLost", true)).toBeUndefined();
});

test("giving a sign-in up says that it is ending, and tells of a key only when it is known", async () => {
  let answered = (_: Error) => {};
  const { start } = device({
    beginAccountLogin: async () => ({ id: "login", url: "", userCode: "WDJB-MJHT" }),
    pollAccountLogin: async () => null,
    cancel: () => new Promise((_, reject) => { answered = reject; }),
  });
  let told = 0;
  const store = createAccountStore(start(), { forget: async () => {}, onAnswerLost: () => { told++; } });
  const pause = (time: number) => new Promise((resolve) => setTimeout(resolve, time));
  await pause(5);
  const signingIn = store.signIn("phala");
  await pause(5);
  expect(store.code()).toBe("WDJB-MJHT");
  store.cancel();
  expect(store.code()).toBeUndefined();
  // The user can choose again at once.
  expect([store.waiting(), store.ending(), told]).toEqual([undefined, true, 0]);
  await pause(1_100);
  expect([store.ending(), told]).toEqual([true, 0]);
  answered(new ServiceError("English", { code: "accountAnswerLost" }));
  expect(await signingIn).toBe(false);
  expect([store.ending(), told, store.error()]).toEqual([false, 1, undefined]);
});

test("a sign-in whose page went away waits, and the next page goes on with it", async () => {
  let approved = false;
  const login = { id: "login", url: "https://example.com", userCode: null };
  const added: unknown[] = [];
  const { state, start } = device({
    beginAccountLogin: async (_, adding) => { added.push(adding); return login; },
    resume: async () => ({ ...login, provider: "redpill", adding: { funding: "credits" } }),
  });
  const service = start();
  await service.signIn("redpill", signal, async () => "1/subscription");
  const page = new AbortController();
  const waiting = service.signIn("redpill", page.signal, async () => { approved = true; return undefined; }, { funding: "credits" });
  page.abort(PAGE_GONE);
  expect(await waiting.catch((reason) => reason)).toBe(PAGE_GONE);
  expect([state.cancelled, approved, added]).toEqual([0, false, [undefined, { funding: "credits" }]]);

  const store = createAccountStore(service, { forget: async () => {} });
  while (store.account()?.paying !== "1/credits") await new Promise((resolve) => setTimeout(resolve, 100));
  expect(ways(store.account())).toEqual(["1/subscription", "1/credits"]);
  expect([store.waiting(), state.cancelled]).toEqual([undefined, 0]);
});

const balance: AccountBalance = {
  balanceUsd: "12.40", canTopUp: false, organizationId: "1", grantedUsd: null,
  scope: { organization: "Alex", workspace: "Default", workspaceId: 1 },
  usedPercent: null, resetsAt: null, planName: null, funding: "subscription", overflowToCredits: null,
};

test("adding a payer still offers a plan in another workspace when usage is missing", async () => {
  const service = device({ getAccountBalance: async () => balance }).start();
  await service.signIn("redpill", signal, async () => "1/credits");
  const next = await service.signIn("redpill", signal, async () => "2/subscription", {});
  expect(next?.paying).toBe("2/subscription");
});

test("a stored billing address gives no permission and a null percentage says nothing about plan ownership", async () => {
  let result: AccountBalance | null = balance;
  const opened: string[] = [];
  const service = device({ balance: async () => result, openTopUp: async (provider) => void opened.push(provider) }).start();
  await service.signIn("redpill", signal, async () => "1/subscription");
  const read = async () => (await service.payers?.refresh())?.payers[0];
  const payer = await read();
  expect(payer?.withoutPlan).toBeUndefined();
  expect(payer?.withoutBilling).toBe(true);
  await service.openBilling();
  result = null;
  expect((await read())?.withoutBilling).toBe(true);
  await service.openBilling();
  expect(opened).toEqual([]);
  result = { ...balance, canTopUp: true };
  expect((await read())?.withoutBilling).toBeUndefined();
  await service.openBilling();
  expect(opened).toEqual(["redpill"]);
});

test("native balance reads that finish late cannot overwrite a newer result or another member", async () => {
  let finish = () => {};
  const slow = () => new Promise<AccountBalance>((resolve) => { finish = () => resolve(balance); });
  let read = slow;
  const { state, start } = device({ balance: () => read() });
  const service = start();
  const signIn = () => service.signIn("redpill", signal, async () => "1/subscription");
  await signIn();
  const old = service.payers?.refresh();
  read = async () => ({ ...balance, balanceUsd: "25" });
  await service.payers?.refresh();
  finish();
  expect((await old)?.payers[0]?.balance?.amount).toBe(25);
  read = slow;
  const previous = service.payers?.refresh();
  state.user = "2";
  await signIn();
  finish();
  expect((await previous)?.payers[0]?.balance).toBeUndefined();
  expect((await service.payers?.use("1/subscription"))?.payers[0]?.balance).toBeUndefined();
});
