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
    listModels: async () => chatModels({ data: [{ id: "m", supported_features: ["tools"], context_length: 200_000 }, { id: "small", supported_features: ["tools"], context_length: 32_000 }, { id: "plain" }] }),
    features: async () => ({ workspace: { maxFileBytes: 1000, maxFiles: 2 }, search: { provider: "P", perDay: 1 }, research: { stepsPerDay: 18, maxSteps: 6 } }),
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
  const seen = () => [store.computerUse(store.asks()), turns.map(({ computer }) => Boolean(computer))];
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

test("a queued question keeps its model, and what is said of it while it is edited is what its request does", async () => {
  const { store } = await afterTwoWindows("field");
  store.setChatComputer(true);
  store.unsent.enqueueDraft("m");
  store.chooseModel("plain");
  const item = store.unsent.queue().find(({ text }) => text === "In the field")!;
  expect([store.computerUse(store.asks()), item.model, store.computerUse({ model: item.model!, research: false }), store.searches(item.model!)]).toEqual(["otherModel", "m", "on", true]);
});

test("a draft that asks for a research says nothing of an ordinary message that is edited", async () => {
  const { store, seen } = await afterTwoWindows("field");
  store.setChatComputer(true);
  store.sendDraft();
  await settle();
  await store.engine.saved();
  store.setResearching(true);
  expect([store.asks(), store.computerUse(store.asks()), store.computerUse({ ...store.asks(), research: false })]).toEqual([{ model: "m", research: true }, "research", "on"]);
  const [question] = store.messages();
  await store.unsent.edit(question!.id, "Edited", "m");
  await settle();
  expect(seen()[1]).toEqual([true, true]);
});

test("only the question of a plan that is changed stays one with a model that has no room for a research", async () => {
  const { store, seen } = await afterTwoWindows("field");
  store.setChatComputer(true);
  store.setResearching(true);
  store.sendDraft();
  await settle();
  await store.engine.saved();
  const [question] = store.messages();
  store.chooseModel("small");
  store.setResearching(true);
  expect([store.asks(), store.computerUse(store.asks()), store.computerUse({ model: "small", research: true })]).toEqual([{ model: "small", research: false }, "on", "research"]);
  await store.unsent.edit(question!.id, "Edited", "small");
  await settle();
  expect(seen()[1]).toEqual([false, false]);
});

/** The app with a service whose proof and replies the test ends. */
async function slowly() {
  const storage = memoryStorage();
  const service = fakeService({ chats: storage });
  let pass = () => {};
  const proof = new Promise<void>((resolve) => { pass = resolve; });
  const store = createChatStore({
    storage, account: "account", device: memoryValues(), online: () => true, host: { openDevice: async () => memoryStorage() },
    transport: {
      ...service.transport, verify: async (...given) => { await proof; await service.transport.verify(...given); },
      listModels: async () => chatModels({ data: [{ id: "m", supported_features: ["tools"] }] }), features: async () => ({ workspace: { maxFileBytes: 1000, maxFiles: 2 } }),
    },
  });
  await store.loaded;
  await settle();
  const ask = async (text: string) => { store.unsent.writeDraft((draft) => ({ ...draft, text })); const gone = store.sendDraft(); await settle(); return gone; };
  const end = async () => { const run = service.requests.at(-1)!; run.push({ type: "text", text: "Yes." }, { type: "finish", truncated: false }); run.end(); await run.stored; await settle(); };
  const had = () => service.requests.map(({ turn }) => Boolean(turn.computer));
  return { store, ask, end, had, requests: service.requests, pass: async () => { pass(); await settle(); await settle(); } };
}

test("a queued question keeps its file, uses the current project and respects turning the computer off for all chats", async () => {
  const { store, ask, end, had, pass, requests } = await slowly();
  await pass();
  expect(await ask("One")).toBe("sent");
  const file = { type: "file", id: "f", name: "notes.txt", mediaType: "text/plain", size: 3, text: "abc" } as const;
  store.unsent.writeDraft((draft) => ({ ...draft, attachments: [file] }));
  expect(await ask("Two")).toBe("queued");
  const project = await store.engine.saveProject({ name: "Kitchen", instructions: "Metric units.", files: [] });
  store.engine.setProject(store.selected().id, project.id);
  store.engine.setComputer(false);
  await end();
  expect(had()).toEqual([true, false]);
  expect(requests[1]?.turn.instructions).toBe("Metric units.");
  expect(requests[1]?.turn.messages.at(-1)?.parts.filter((part) => part.type === "file")).toEqual([file]);
});

for (const on of [false, true]) {
  test(`a question sent ${on ? "with" : "without"} the computer stays so when the menu is changed before it goes`, async () => {
    const { store, ask, end, had, pass } = await slowly();
    // While the connection is proven, in a chat not begun.
    store.setChatComputer(on);
    expect(await ask("One")).toBe("proving");
    store.setChatComputer(!on);
    await pass();
    expect([had(), store.computerUse(store.asks())]).toEqual([[on], on ? "off" : "on"]);
    // While a reply is written, in a saved one.
    store.setChatComputer(on);
    expect(await ask("Two")).toBe("queued");
    expect(await ask("Three")).toBe("queued");
    store.setChatComputer(!on);
    // Changed and saved, it has what stands below it then.
    store.unsent.changeQueued(store.unsent.queue()[1]!.id, "Three, changed");
    await end();
    expect(had()).toEqual([on, on]);
    await end();
    expect([had(), store.computerUse(store.asks())]).toEqual([[on, on, !on], on ? "off" : "on"]);
  });
}
