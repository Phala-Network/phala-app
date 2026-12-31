// What the start does when the service does not take the sign-in, or somebody signs in to another account.
import { mount } from "nsh";
import { expect, test } from "nsh/test";
import { memoryValues, plainStorage } from "./engine/storage";
import { ChatError } from "./engine/types";
import type { SealedReply, ServicePlatform } from "./service/channel";
import { type AccountKey, holdKey, type KeyWrap, newAccountKey } from "./service/keys";
import { newRecoveryCode, wrapWithCode } from "./service/recovery";
import { createVaultStore, type VaultDevice, type VaultStore } from "./vault-store";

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
  const store = createVaultStore({ account: "one", name: "One", addresses: [ADDRESS], platform, device, askLoss: async () => undefined });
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

const FIRST = "01941a00-0000-7000-8000-000000000001";
const SECOND = "01941a00-0000-7000-8000-000000000002";

/** A device that keeps what is written, and a service whose answers the test gives one by one. */
async function byHand() {
  const keyOf = (vault: string) => holdKey(newAccountKey(), { vault, version: 1 });
  let kept: AccountKey | undefined = await keyOf(FIRST);
  const opened: string[] = [];
  /** What the user says when asked about the loss, and what was kept at each question. */
  const answers: ("replace" | "read" | undefined)[] = [];
  const questions: (string | undefined)[] = [];
  const vaultNow = () => kept?.vault;
  /** Something that another tab does just before a key is written here. */
  const otherTab: { writes?: () => void } = {};
  const asked: { path: string; answer: (status: number, value: object) => void }[] = [];
  const platform = {
    openChannel: () => ({
      confirm: async () => {},
      send: ({ path }) => new Promise<SealedReply>((resolve) => {
        asked.push({ path, answer: (status, value) => resolve({ status, body: new Response(JSON.stringify(value)).body! }) });
      }),
    }),
  } as Pick<ServicePlatform, "openChannel"> as ServicePlatform;
  const device = {
    readKey: async () => kept,
    async writeKey(_account, key, _raw, instead) {
      otherTab.writes?.();
      if (kept && kept.vault !== key.vault && kept.vault !== instead) return false;
      kept = key;
      return true;
    },
    removeKey: async () => { kept = undefined; },
    openCopy: (_account, vault) => { opened.push(vault); return memoryValues(); },
    openDrafts: async () => plainStorage(memoryValues()),
  } as Partial<VaultDevice> as VaultDevice;
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ instances: [{ url: ADDRESS, accepting: true }] }))) as typeof fetch;
  let store!: VaultStore;
  const leave = mount(() => {
    store = createVaultStore({ account: "one", name: "One", addresses: [ADDRESS], platform, device, askLoss: async () => { questions.push(vaultNow()); return answers.shift(); } });
    return null;
  });
  const until = async (done: () => unknown) => {
    for (let tries = 0; !done() && tries < 200; tries++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(Boolean(done())).toBe(true);
  };
  const next = async (path: string) => {
    await until(() => asked.some((request) => request.path === path));
    return asked.splice(asked.findIndex((request) => request.path === path), 1)[0]!.answer;
  };
  const list = (...ids: string[]) => ({ more: false, vaults: ids.map((id) => ({ id, created_on: "2026-12-30", used_on: "2026-12-30", key_version: 1, wraps: [] })) });
  return {
    store, leave, until, next, list, opened, asked, answers, questions, otherTab, vault: vaultNow,
    /** Returns how to write the same key once more. */
    async write(vault: string) {
      const key = await keyOf(vault);
      const again = () => { kept = key; };
      again();
      return again;
    },
    end: () => { leave(); globalThis.fetch = real; },
  };
}
const THIRD = "01941a00-0000-7000-8000-000000000003";
const LOCKED = { error: { kind: "locked", message: "Locked." } };
const deleted = (vault: string) => ({ error: { kind: "vaultDeleted", message: "Deleted." }, vault });
/** Long enough for what an answer sets off. */
const pause = () => new Promise((resolve) => setTimeout(resolve, 50));

test("only the newest check acts, and none deletes a key that was written meanwhile", async () => {
  const { store, next, list, write, vault, until, opened, end } = await byHand();
  (await next("/v1/vaults"))(200, list(FIRST));
  const late = await next("/v1/vault");
  // Another tab deleted the first chats and made others.
  await write(SECOND);
  store.retry();
  (await next("/v1/vaults"))(200, list(SECOND));
  (await next("/v1/vault"))(200, { id: SECOND });
  await until(() => store.state().state === "open");
  late(410, deleted(FIRST));
  await pause();
  expect([vault(), store.state().state, opened]).toEqual([SECOND, "open", [SECOND]]);

  // The same with no other check here: what was asked for is not what is kept now.
  store.retry();
  (await next("/v1/vaults"))(200, list());
  const answer = await next("/v1/vault");
  await write(FIRST);
  answer(410, deleted(SECOND));
  (await next("/v1/vaults"))(200, list(FIRST));
  (await next("/v1/vault"))(200, { id: FIRST });
  await until(() => store.state().state === "open");
  expect(vault()).toBe(FIRST);
  end();
});

test("a check under way at sign-out opens and deletes nothing any more", async () => {
  for (const [status, value] of [[200, { id: FIRST }], [410, deleted(FIRST)], [500, {}]] as const) {
    const { leave, next, list, vault, opened, end } = await byHand();
    (await next("/v1/vaults"))(200, list(FIRST));
    const answer = await next("/v1/vault");
    leave();
    answer(status, value);
    await pause();
    expect([vault(), opened]).toEqual([FIRST, []]);
    end();
  }
});

test("while the chats are locked their copy can be read, and the service is not asked", async () => {
  const { store, next, list, vault, until, asked, end } = await byHand();
  (await next("/v1/vaults"))(200, list());
  (await next("/v1/vault"))(403, LOCKED);
  await until(() => store.state().state === "locked");
  await store.readCopy();
  const state = store.state();
  if (state.state !== "open") throw new Error("The copy is not open.");
  expect([state.reading, state.session.vault, store.onlyHere()]).toEqual([true, FIRST, true]);
  await expect(state.session.transport.listModels(new AbortController().signal)).rejects.toThrow("could not be reached");
  await expect(state.session.transport.verify(new AbortController().signal, () => {}, true)).rejects.toThrow("could not be reached");
  await expect(state.session.storage.write({ chat: SECOND, id: SECOND, revision: 1, data: "{}" })).rejects.toThrow();
  expect([asked.length, vault()]).toEqual([0, FIRST]);
  store.retry();
  (await next("/v1/vaults"))(200, list(FIRST));
  (await next("/v1/vault"))(200, { id: FIRST });
  await until(() => store.state().state === "open");
  expect(store.onlyHere()).toBe(false);
  end();
});

test("the key to a copy is replaced by that of other chats only when the user says so", async () => {
  const { store, next, list, vault, until, answers, questions, asked, otherTab, write, end } = await byHand();
  const code = newRecoveryCode();
  const raw = newAccountKey();
  const other = list(SECOND);
  const others = { ...other, vaults: other.vaults.map((listed) => ({ ...listed, wraps: [] as KeyWrap[] })) };
  others.vaults[0]!.wraps.push(await wrapWithCode(code, SECOND, raw));
  const locked = async () => {
    (await next("/v1/vaults"))(200, others);
    (await next("/v1/vault"))(403, LOCKED);
    await until(() => store.state().state === "locked");
  };
  const unlock = async (answer: "replace" | "read" | undefined) => {
    answers.push(answer);
    const done = store.unlockWithCode(code);
    (await next("/v1/vaults"))(200, others);
    (await next("/v1/vault"))(200, { id: SECOND });
    await done;
  };
  await locked();
  const before = store.state();
  await unlock(undefined);
  expect([store.state(), vault(), store.error()]).toEqual([before, FIRST, undefined]);
  // Nor does anything happen when new chats are given up at the question.
  answers.push(undefined);
  await store.startNew();
  expect([store.state(), vault(), asked.length]).toEqual([before, FIRST, 0]);
  await unlock("read");
  const reading = store.state();
  expect([reading.state === "open" && reading.session.vault, store.onlyHere(), vault()]).toEqual([FIRST, true, FIRST]);
  store.retry();
  await locked();
  // A yes ends with the page of the new chats.
  for (let time = 0; time < 2; time++) {
    answers.push("replace");
    await store.startNew();
    expect(store.state().state).toBe("saveCode");
    store.back();
  }
  expect([vault(), questions.length]).toEqual([FIRST, 5]);
  // It is for the key that was kept at the question, not for one that another tab wrote since.
  const third = await write(THIRD);
  await write(FIRST);
  otherTab.writes = () => { otherTab.writes = undefined; third(); };
  answers.push("replace");
  await unlock(undefined);
  expect([store.state().state, vault(), questions.slice(5)]).toEqual(["locked", THIRD, [FIRST, THIRD]]);
  await unlock("replace");
  expect([store.state().state, vault(), questions.slice(7)]).toEqual(["open", SECOND, [THIRD]]);
  end();
});

test("a key goes only when the service says that its own vault was deleted", async () => {
  const { store, next, list, vault, until, opened, end } = await byHand();
  for (const [status, value] of [[403, LOCKED], [410, deleted(SECOND)]] as const) {
    (await next("/v1/vaults"))(200, list());
    (await next("/v1/vault"))(status, value);
    await until(() => store.state().state !== "checking");
    expect([store.state(), vault(), opened]).toEqual([{ state: "locked", vaults: [], hasCopy: true }, FIRST, []]);
    store.retry();
  }
  (await next("/v1/vaults"))(200, list());
  (await next("/v1/vault"))(410, deleted(FIRST));
  (await next("/v1/vaults"))(200, list());
  await until(() => store.state().state === "new");
  expect(vault()).toBe(undefined);
  end();
});
