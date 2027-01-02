// On the page of a new chat a question does with the computer what the menu says there, whichever window wrote it.
import { signal } from "nsh";
import { expect, test } from "nsh/test";
import { createChatEngine } from "./engine/engine";
import { fakeService } from "./engine/fake-service";
import { inTurns, memoryStorage, memoryValues } from "./engine/storage";
import type { ChatState, Turn } from "./engine/types";
import { chatModels } from "./engine/wire";
import { createChatStore } from "./store";
import { createUnsent } from "./unsent";

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

/** The app opened again, after two windows left a draft each for a new chat: one in the field, and one held from the other window. */
async function afterTwoWindows(off: "field" | "held") {
  const [disk, storage] = [{ ...memoryStorage(), alone: inTurns() }, memoryStorage()];
  const turns: Turn[] = [];
  const transport = {
    ...fakeService({ chats: storage, answer: (turn) => { turns.push(turn); return {}; } }).transport,
    listModels: async () => chatModels({ data: [{ id: "m", supported_features: ["tools"] }] }),
    features: async () => ({ workspace: { maxFileBytes: 1000, maxFiles: 2 } }),
  };
  const open = async () => {
    const lifetime = new AbortController();
    let publish = (_: ChatState) => {};
    const engine = createChatEngine({ transport, storage, account: "account", device: memoryValues(), onChange: (next) => publish(next) });
    const state = signal(engine.state());
    publish = state.set;
    const unsent = createUnsent({
      engine, state, open: () => true, modelFor: () => "m", takes: () => true, onLeft: () => {}, onHeld: () => {}, storage, loaded: engine.load(), signal: lifetime.signal, device: Promise.resolve(disk),
    });
    await settle();
    return {
      unsent,
      async write(text: string, isOff: boolean) {
        unsent.writeDraft((draft) => ({ ...draft, text }));
        if (isOff) { engine.setChatComputer(false); unsent.noteComputer(false); }
        await unsent.flush();
      },
      close: async () => { lifetime.abort(); await unsent.flush(); await settle(); engine.dispose(); },
    };
  };
  const [first, second] = [await open(), await open()];
  await first.write("Held", off === "held");
  // The later draft is the one that comes back into the field.
  await settle();
  await second.write("In the field", off === "field");
  await first.close();
  await second.close();
  const store = createChatStore({ storage, transport, account: "account", device: memoryValues(), online: () => true, host: { openDevice: async () => disk } });
  await store.loaded;
  await settle();
  expect([store.ready(), store.unsent.draft().text, store.unsent.queue().map(({ text, held }) => [text, held])]).toEqual([true, "In the field", [["Held", true]]]);
  /** What the menu says, and whether each question so far had the computer. */
  const seen = () => [store.computerUse(), turns.map(({ computer }) => Boolean(computer))];
  return { store, seen };
}

for (const off of ["field", "held"] as const) {
  test(`with the computer off for the draft ${off === "field" ? "in the field" : "held from another window"}, neither question has it`, async () => {
    const { store, seen } = await afterTwoWindows(off);
    expect(seen()).toEqual(["off", []]);
    store.unsent.sendQueued();
    await settle();
    expect([store.unsent.draft().text, seen()]).toEqual(["In the field", ["off", [false]]]);
    store.sendDraft();
    await settle();
    expect(seen()).toEqual(["off", [false, false]]);
  });
}

test("turned on again after the app was opened, the held question has the computer", async () => {
  for (const off of ["field", "held"] as const) {
    const { store, seen } = await afterTwoWindows(off);
    store.setChatComputer(true);
    expect(seen()).toEqual(["on", []]);
    store.unsent.sendQueued();
    await settle();
    expect(seen()).toEqual(["on", [true]]);
  }
});

test("the line says that the computer is there only when the next question has it", async () => {
  const { store, seen } = await afterTwoWindows("field");
  store.setChatComputer(true);
  const ask = async (text: string) => { store.unsent.writeDraft((draft) => ({ ...draft, text })); store.sendDraft(); await settle(); await store.engine.saved(); };
  await ask("With it");
  expect(seen()).toEqual(["on", [true]]);
  store.setChatComputer(false);
  await ask("Without it");
  expect(seen()).toEqual(["off", [true, false]]);
  store.setChatComputer(true);
  store.engine.setComputer(false);
  await ask("Off for all chats");
  expect(seen()).toEqual(["settings", [true, false, false]]);
  store.engine.setComputer(true);
  store.engine.create({ temporary: true });
  await ask("In a temporary chat");
  expect(seen()).toEqual(["temporary", [true, false, false, false]]);
});
