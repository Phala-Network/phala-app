import { signal } from "nsh";
import { expect, test } from "nsh/test";
import { fakeService, idleService } from "./engine/fake-service";
import { type HeadChange, memoryStorage, memoryValues } from "./engine/storage";
import { ChatError, type Features, type Turn } from "./engine/types";
import { chatModels } from "./engine/wire";
import { createChatStore } from "./store";

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
const models = chatModels({ data: [{ id: "m", reasoning: { mandatory: false, supported_efforts: ["high", "none"], default_effort: "high" } }] });

/** Sends one message where the user turned thinking off earlier, and the service answers so when asked what it offers. */
async function sentWith(...answers: (Features | undefined)[]) {
  const turns: Turn[] = [];
  const storage = memoryStorage();
  const device = memoryValues();
  await device.setItem("chat.thinking", JSON.stringify({ m: "none" }));
  const store = createChatStore({
    account: "account", storage, device, online: () => true,
    transport: {
      ...fakeService({ chats: storage, answer: (turn) => { turns.push(turn); return {}; } }).transport,
      listModels: async () => models,
      features: async () => {
        const answer = answers.shift();
        if (!answer) throw new ChatError("network", "No answer.");
        return answer;
      },
    },
  });
  await settle();
  store.engine.send({ text: "Hi" }, "m");
  await settle();
  return { sent: turns.map(({ thinking }) => thinking), shown: store.thinking()?.chosen, kept: store.selected().thinking };
}

test("a chosen level of thinking is asked about again before the message goes, and stays with the chat if it cannot be had", async () => {
  expect(await sentWith({ reasoning: {} })).toEqual({ sent: ["none"], shown: "none", kept: { m: "none" } });
  expect(await sentWith(undefined, { reasoning: {} })).toEqual({ sent: ["none"], shown: "none", kept: { m: "none" } });
  expect(await sentWith(undefined, undefined)).toEqual({ sent: [undefined], shown: undefined, kept: { m: "none" } });
  // This service never had it.
  expect(await sentWith({})).toEqual({ sent: [undefined], shown: undefined, kept: undefined });
});

test("only the start takes a proof that was just made: not a user who asks, nor a connection that comes back", async () => {
  const checks: boolean[] = [];
  const idle = idleService({});
  const online = signal(true);
  const open = () => createChatStore({
    account: "account", storage: memoryStorage(), device: memoryValues(), online,
    transport: { ...idle, verify: async (signal, report, again) => { checks.push(again); await idle.verify(signal, report, again); throw new ChatError("network", "No answer."); } },
  });
  const store = open();
  await settle();
  await store.connect();
  online.set(false);
  await settle();
  online.set(true);
  await settle();
  expect(checks).toEqual([false, true, true]);
  online.set(false);
  open();
  await settle();
  online.set(true);
  await settle();
  // Both stores: neither had a connection until now.
  expect(checks.slice(3)).toEqual([true, true]);
});

test("the models are still loading when an earlier reading of them ends first", async () => {
  const answers: ((listed: typeof models) => void)[] = [];
  const store = createChatStore({
    account: "account", storage: memoryStorage(), device: memoryValues(), online: () => true,
    transport: { ...idleService({}), listModels: () => new Promise((resolve) => { answers.push(resolve); }), features: async () => ({}) },
  });
  await settle();
  void store.connect();
  await settle();
  expect([answers.length, store.listing()]).toEqual([2, true]);
  answers[0]!([]);
  await settle();
  expect(store.listing()).toBe(true);
  answers[1]!(models);
  await settle();
  expect([store.listing(), store.models().length]).toEqual([false, 1]);
});

test("what is written for a chat goes with it when another device deletes it", async () => {
  let tell = (_changes: HeadChange[]) => {};
  const storage = { ...memoryStorage(), changes: () => new Promise<HeadChange[]>((resolve) => { tell = resolve; }) };
  const store = createChatStore({ account: "account", storage, device: memoryValues(), online: () => true, transport: fakeService({ chats: storage, answer: () => ({}) }).transport });
  await settle();
  store.engine.send({ text: "Hi" }, "m");
  await settle();
  const { id } = store.selected();
  store.unsent.writeDraft((draft) => ({ ...draft, text: "Not sent" }));
  tell([{ chat: id, head: undefined }]);
  await settle();
  expect([store.selected().id === id, store.unsent.any()]).toEqual([false, false]);
});
