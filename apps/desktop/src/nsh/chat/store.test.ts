import { expect, test } from "nsh/test";
import { idleService } from "./engine/idle-service";
import { memoryStorage, memoryValues } from "./engine/storage";
import { ChatError, type Features, type Turn } from "./engine/types";
import { chatModels } from "./engine/wire";
import { createChatStore } from "./store";

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
const models = chatModels({ data: [{ id: "m", reasoning: { mandatory: false, supported_efforts: ["high", "none"], default_effort: "high" } }] });

/** Sends one message where the user turned thinking off earlier, and the service answers so when asked what it offers. */
async function sentWith(...answers: (Features | undefined)[]) {
  const turns: Turn[] = [];
  const device = memoryValues();
  await device.setItem("chat.thinking", JSON.stringify({ m: "none" }));
  const store = createChatStore({
    account: "account", storage: memoryStorage(), device, online: () => true,
    transport: idleService({
      listModels: async () => models,
      features: async () => {
        const answer = answers.shift();
        if (!answer) throw new ChatError("network", "No answer.");
        return answer;
      },
      start: async (turn) => { turns.push(turn); return { startedAt: 0, created: true }; },
      follow: async function* () { yield { cursor: 1, at: 0, event: { type: "end", state: "done" } }; },
    }),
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
