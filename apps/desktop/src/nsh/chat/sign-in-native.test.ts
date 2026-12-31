import { expect, test } from "nsh/test";
import type { Account } from "./account-store";
import type { SealedValues } from "./device-native";
import { nativeSignIn } from "./sign-in-native";

type Api = Parameters<typeof nativeSignIn>[0];

/** RedPill with a plan and two workspaces, and the native side that keeps the keys. */
function device() {
  const saved = new Map<string, string>();
  const files: SealedValues = {
    open: async () => ({ state: "ready", items: [...saved] }),
    set: async (_, key, text) => void saved.set(key, text),
    remove: async (_, key) => saved.delete(key),
    clear: async () => saved.clear(),
  };
  const state = { user: "1", held: [] as string[], cancelled: 0 };
  const api = {
    beginAccountLogin: async () => ({ id: "login", url: "", userCode: null }),
    pollAccountLogin: async () => ({
      auth: { kind: "oauth", accountId: state.user, accountName: "Alex", scope: { organizationSlug: "alex" } },
      workspaces: [{ id: 1, name: "Default", isDefault: true }, { id: 2, name: "Studio", isDefault: false }],
    }),
    cancelAccountLogin: async () => void state.cancelled++,
    getAccountBalance: async () => ({ usedPercent: 0 }),
    finish: async ({ payer, account }: { payer: string; account: string }) => { state.held = [payer, ...account === "redpill-1" ? state.held.filter((id) => id !== payer) : []]; },
    payers: async () => state.held,
    usePayer: async (id: string) => { state.held = [id, ...state.held.filter((other) => other !== id)]; },
    removePayer: async (id: string) => { state.held = state.held.filter((other) => other !== id); },
    balance: async () => ({ balanceUsd: "12.40", planName: "Pro", usedPercent: 62, resetsAt: "2027-01-04T00:00:00Z" }),
  } as unknown as Api;
  return { state, start: () => nativeSignIn(api, files) };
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
  expect(read?.payers[0]).toMatchObject({ plan: { name: "Pro", usedPercent: 62 } });
  expect(read?.payers[1]?.plan).toBeUndefined();
  // The app ended before it could write down what the keys had become.
  state.held = ["1/credits", "2/subscription"];
  expect((await start().restore())?.paying).toBe("1/credits");
  const again = start();
  await again.restore();
  await again.payers!.remove("2/subscription");
  expect(ways(await start().restore())).toEqual(["1/credits"]);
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
  const api = { signOut: async () => { ended++; return null; } } as Partial<Api> as Api;
  await expect(nativeSignIn(api, files).signOut()).rejects.toThrow("in use");
  expect(ended).toBe(1);
});
