// A question reads exactly the folders that stood under it at Send, or it waits.
import { expect, test } from "nsh/test";
import { sampleFolders } from "../demo/folders";
import { fakeService } from "../engine/fake-service";
import { inTurns, memoryStorage, memoryValues } from "../engine/storage";
import type { Turn } from "../engine/types";
import { chatModels } from "../engine/wire";
import { createChatStore } from "../store";
import { folderEngine } from "./folder-read";

const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

/** A computer whose permissions, chats and drafts outlast each window. Two folders are trusted already. */
async function computer({ answers = true } = {}) {
  const gone: string[] = [];
  const sample = sampleFolders(undefined, ["Workshop", "Reports"], () => gone);
  /** How often the permissions cannot be read from now on. */
  const fails = { times: 0 };
  const host: typeof sample = { ...sample, control: async (account, request) => {
    if (JSON.parse(request).action === "folders" && fails.times-- > 0) throw new Error("Busy");
    return sample.control(account, request);
  } };
  const native = async (action: string, args: object) => void await host.control("account", JSON.stringify({ action, ...args }));
  for (const id of ["workshop", "reports"]) await native("allow", { id, chat: "elsewhere" });
  const [disk, chats, device] = [{ ...memoryStorage(), alone: inTurns() }, memoryStorage(), memoryValues()];
  const turns: Turn[] = [];
  const service = fakeService({ chats, answer: answers ? (turn) => { turns.push(turn); return {}; } : undefined });
  const open = async ({ selected, proof }: { selected?: string; proof?: Promise<void> } = {}) => {
    const store = createChatStore({
      account: "account", device, online: () => true, selected, storage: service.storage,
      host: { openDevice: async () => disk, folders: host },
      transport: {
        ...service.transport, folder: async () => ({}),
        verify: async (...given) => { await proof; await service.transport.verify(...given); },
        listModels: async () => chatModels({ data: [{ id: "m", supported_features: ["tools"], context_length: 200_000 }] }),
        features: async () => ({ folder: ["folder-read"], workspace: { maxFileBytes: 1000, maxFiles: 2 }, research: { stepsPerDay: 18, maxSteps: 6 } }),
      },
    });
    await store.loaded;
    await settle();
    const write = (text: string) => store.unsent.writeDraft((draft) => ({ ...draft, text }));
    const names = () => store.foldersOn().map(({ name }) => name);
    const line = () => names().join("+") || store.computerUse(store.asks());
    const send = async (text: string) => { write(text); const gone = store.sendDraft(); await settle(); return gone; };
    const choose = (...ids: string[]) => store.unsent.chooseFolders(ids);
    return { store, write, line, send, choose };
  };
  /** What each question went with. */
  const went = () => turns.map(({ folder, computer }) => folder?.names.join("+") ?? (computer ? "on" : "none"));
  return { open, went, gone, native, service, fails };
}

if (!folderEngine) test("an app without folders keeps no choice of them", async () => {
  const { open } = await computer();
  const { store } = await open();
  expect([store.folders, store.unsent.folders()]).toEqual([undefined, []]);
});
else {
  test("the folder of a chat that is deleted does not go to another new chat", async () => {
    const { open, went } = await computer();
    const { store, line, send, choose } = await open();
    await send("Older");
    const older = store.selected().id;
    store.engine.create();
    choose("workshop");
    await send("First");
    const first = store.selected().id;
    expect([line(), went()]).toEqual(["Workshop", ["on", "Workshop"]]);
    store.engine.select(older);
    await store.engine.bin(first);
    await store.engine.remove(first);
    await settle();
    store.engine.create();
    expect(line()).toBe("on");
    await send("Next");
    expect(went()).toEqual(["on", "Workshop", "on"]);
  });

  test("a draft that is left keeps its folders, and is not sent while one of them is missing", async () => {
    const { open, went, gone } = await computer();
    const { store, write, line, choose } = await open();
    store.engine.create();
    choose("workshop", "reports");
    write("Compare them");
    store.engine.create({ temporary: true });
    gone.push("Workshop");
    store.engine.create();
    await store.folders!.refresh();
    expect([line(), store.folderUse(store.asks()), store.sendDraft()]).toEqual(["Workshop+Reports", "gone", undefined]);
    gone.pop();
    await store.folders!.refresh();
    expect(store.sendDraft()).toBe("sent");
    await settle();
    expect(went()).toEqual(["Workshop+Reports"]);
  });

  test("nothing is sent before it is known which folders the chat has, and then it goes with those", async () => {
    const { open, went } = await computer();
    const before = await open();
    before.choose("workshop");
    await before.send("First");
    const selected = before.store.selected().id;
    await before.store.engine.saved();
    let pass = () => {};
    const after = await open({ selected, proof: new Promise((resolve) => { pass = resolve; }) });
    expect([after.line(), await after.send("Second")]).toEqual(["Workshop", "proving"]);
    pass();
    await settle();
    await settle();
    expect(went()).toEqual(["Workshop", "Workshop"]);
  });

  test("while the permissions cannot be read, a chat that had a folder sends nothing, and others do", async () => {
    const { open, went, fails } = await computer();
    const before = await open();
    await before.send("Plain");
    const plain = before.store.selected().id;
    before.store.engine.create();
    before.choose("workshop");
    await before.send("First");
    const selected = before.store.selected().id;
    await before.store.engine.saved();
    fails.times = Infinity;
    const { store, send, line } = await open({ selected });
    expect([await send("Second"), store.unsent.draft().text, typeof store.readFolders()]).toEqual([undefined, "Second", "function"]);
    // Another answer is refused too.
    store.engine.retry(store.messages().at(-1)!.id, "m");
    await settle();
    const last = store.messages().at(-1)!;
    expect([last.role === "assistant" && last.error?.kind, went()]).toEqual(["folderUnavailable", ["on", "Workshop"]]);
    store.engine.select(plain);
    await settle();
    expect([store.readFolders(), await send("More")]).toEqual([undefined, "sent"]);
    store.engine.select(selected);
    fails.times = 0;
    store.readFolders()!();
    await settle();
    expect([line(), store.sendDraft()]).toEqual(["Workshop", "sent"]);
    await settle();
    expect(went()).toEqual(["on", "Workshop", "on", "Workshop"]);
  });

  test("a queued research that is changed takes no folder chosen for the next question", async () => {
    const { open, service } = await computer({ answers: false });
    const { store, send, line } = await open();
    await send("First");
    store.setResearching(true);
    expect(await send("Look into it")).toBe("queued");
    await store.folders!.add(store.selected().id, "workshop");
    expect(line()).toBe("Workshop");
    store.unsent.changeQueued(store.unsent.queue()[0]!.id, "Look into it well");
    service.requests[0]!.push({ type: "text", text: "Yes." }, { type: "finish", truncated: false });
    service.requests[0]!.end();
    await service.requests[0]!.stored;
    await settle();
    await settle();
    expect(service.requests.slice(1).map(({ turn }) => [turn.plan, turn.folder])).toEqual([[true, undefined]]);
  });

  test("a queued question goes with what it was sent with, and waits when that was taken off in another window", async () => {
    const { open, service, native } = await computer({ answers: false });
    const { store, line, send, choose } = await open();
    const answered = async (index: number) => { service.requests[index]!.push({ type: "text", text: "Yes." }, { type: "finish", truncated: false }); service.requests[index]!.end(); await service.requests[index]!.stored; await settle(); await settle(); };
    const went = () => service.requests.map(({ turn }) => turn.folder?.names.join("+"));
    choose("workshop");
    await send("First");
    const chat = store.selected().id;
    expect(await send("Second")).toBe("queued");
    await store.folders!.add(chat, "reports");
    expect(line()).toBe("Workshop+Reports");
    await answered(0);
    expect(went()).toEqual(["Workshop", "Workshop"]);
    expect(await send("Third")).toBe("queued");
    // This window has not heard of it.
    await native("remove", { id: "reports", chat });
    await answered(1);
    expect([went().length, store.unsent.queue().map(({ text }) => text), store.unsent.hold(), line()]).toEqual([2, ["Third"], "folder", "Workshop"]);
    // Changed by the user it goes with what stands there now.
    store.unsent.changeQueued(store.unsent.queue()[0]!.id, "Third");
    store.unsent.sendQueued();
    await settle();
    expect(went()).toEqual(["Workshop", "Workshop", "Workshop"]);
  });

  test("a question for a new chat that waits for the proof is held once its folder is removed", async () => {
    const { open, went } = await computer();
    let pass = () => {};
    const { store, line, send, choose } = await open({ proof: new Promise((resolve) => { pass = resolve; }) });
    choose("workshop");
    expect(await send("First")).toBe("proving");
    expect(line()).toBe("Workshop");
    await store.folders!.forget("workshop");
    pass();
    await settle();
    await settle();
    expect([went(), store.unsent.queue().length, store.unsent.hold()]).toEqual([[], 1, "folder"]);
  });

  test("a question that says nothing of folders, as one kept by an older version, goes without", async () => {
    const { open, went } = await computer();
    const { store, send, choose } = await open();
    choose("workshop");
    await send("First");
    store.unsent.sendTo(store.selected().id, "Older", "m");
    await settle();
    expect(went()).toEqual(["Workshop", "on"]);
  });

  test("without the computer, a folder that comes and goes does not turn it on", async () => {
    const { open, went } = await computer();
    const { store, line, send, choose } = await open();
    store.setChatComputer(false);
    choose("workshop");
    store.engine.create({ temporary: true });
    store.engine.create();
    expect(line()).toBe("Workshop");
    choose();
    expect(line()).toBe("off");
    await send("Alone");
    expect(went()).toEqual(["none"]);
  });

  test("a draft that asks for a research takes no folder while another question is edited", async () => {
    const { open } = await computer();
    const { store, write } = await open();
    write("Look into it");
    store.setResearching(true);
    expect(store.folderUse({ model: "m", research: false })).toBe("research");
    store.setResearching(false);
    expect(store.folderUse({ model: "m", research: false })).toBe("on");
  });
}
