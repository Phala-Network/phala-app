import { mount, signal } from "nsh";
import { expect, test } from "nsh/test";
import { sampleFolders } from "../demo/folders";
import { fromUtf8, utf8 } from "../service/bytes";
import { createUnsent } from "../unsent";
import { createChatEngine } from "./engine";
import { fakeService, idleService } from "./fake-service";
import { createWriter } from "./folder-create";
import { addsTo, changeOf, createEditor, whereNow } from "./folder-edit";
import { createFolders } from "./folder-read";
import { memoryStorage, memoryValues, type ChatStorage } from "./storage";
import { recordsOf } from "./stored";
import { activePath, versionsOf } from "./tree";
import type { ChatState, Conversation, FolderResult, FolderStep, Message } from "./types";

const tick = () => new Promise((done) => setTimeout(done, 1));

test("only an enabled run can edit, Manual shows exact passages and Allow refuses a changed version", async () => {
  const files = { "day.csv": utf8("one,two\n3,4") };
  const host = sampleFolders(files);
  let enabled = false;
  const editor = createEditor("account", host, () => enabled);
  const writing = createWriter("account", host, () => true, undefined, editor);
  const input = { folder: 0, path: "day.csv", before: "one", after: "two\u200b" };
  const edit = (): FolderStep => ({ name: "folder_edit", step: crypto.randomUUID(), input, remaining_ms: 120000 });
  let pending = edit();
  const answers: FolderResult[] = [];
  const transport = idleService({ folder: async (_run, _token, _signal, result) => {
    if (result) answers.push(result);
    return { pending };
  } });
  const folders = createFolders("account", host, transport, () => true, undefined, undefined, undefined, writing);
  const chat = "chat";
  await folders.choose(chat, async () => true);
  const turn = { id: "run", model: "m", messages: [] };
  const answer = () => folders.answer(chat, turn.id, new AbortController().signal);
  expect((await folders.prepare(chat, turn))?.batches).toEqual(["folder-read", "folder-create"]);
  enabled = true;
  await answer();
  expect(answers).toEqual([]);
  await folders.finish(turn.id);
  expect((await folders.prepare(chat, turn))?.batches).toEqual(["folder-read", "folder-create", "folder-edit"]);
  const read = async () => {
    pending = { ...edit(), name: "folder_read", input: { folder: 0, path: "day.csv" } };
    await answer();
    expect(answers.at(-1)?.error).toBe(undefined);
  };
  await read();
  expect(folders.selected(chat)[0]?.scope).toBe("create");
  for (const stop of [true, false]) {
    pending = edit();
    const abort = new AbortController();
    const work = folders.answer(chat, turn.id, abort.signal).catch(() => undefined);
    for (let i = 0; i < 100 && !writing.questions().length; i++) await tick();
    const question = writing.questions()[0];
    if (!question) throw new Error("Missing Auto permission");
    expect(question.upgrade).toBe("change");
    if (stop) abort.abort(); else question.deny();
    await work;
    await folders.refresh();
    expect(folders.selected(chat)[0]?.scope).toBe("create");
    expect(fromUtf8(files["day.csv"])).toBe("one,two\n3,4");
  }
  await writing.setMode(chat, "manual");
  pending = edit();
  const work = answer();
  for (let i = 0; i < 100 && !writing.questions().length; i++) await tick();
  const change = writing.questions()[0];
  if (!change) throw new Error("No Manual review");
  expect(change.upgrade).toBe("change");
  expect(change.before).toBe("one");
  expect(change.after).toBe("two\u200b");
  // In its place, as whole lines.
  expect(change.change).toEqual({ line: 1, above: [], removed: ["one,two"], added: ["two\u200b,two"], below: ["3,4"] });
  files["day.csv"] = utf8("one,other");
  change.allow();
  await work;
  // What is said of the folder is true at once.
  expect(folders.selected(chat)[0]?.scope).toBe("change");
  expect(answers.at(-1)?.error).toBe("refused");
  expect(fromUtf8(files["day.csv"])).toBe("one,other");
  // Nobody is asked about a passage that is not there once, or a file that is gone.
  files["day.csv"] = utf8("one,one");
  await read();
  for (const lost of [false, true]) {
    if (lost) delete (files as Record<string, Uint8Array>)["day.csv"];
    pending = edit();
    await answer();
    expect(answers.at(-1)?.error).toBe("refused");
  }
  files["day.csv"] = utf8("one,other");
  await read();
  await folders.refresh();
  expect(folders.selected(chat)[0]?.scope).toBe("change");
  await writing.setMode(chat, "auto");
  pending = edit();
  await answer();
  expect(answers.at(-1)?.text).toBe("Changed.");
  const card = writing.card(chat, turn.id, { type: "tool", callId: pending.step, name: pending.name, input, state: "output-available" });
  if (!card) throw new Error("No card");
  expect(await card.context?.()).toEqual({ line: 1, above: [], removed: ["one,other"], added: ["two\u200b,other"], below: [] });
  expect(fromUtf8(await card.open())).toBe("two\u200b,other");
  await folders.finish(turn.id);
});

const user = (id: string, parentId: string | null, createdAt: number): Message => ({
  id, parentId, createdAt, role: "user", parts: [{ type: "text", text: id }],
});
const reply = (id: string, parentId: string, createdAt: number): Message => ({
  id, parentId, createdAt, role: "assistant", model: "m", status: "done",
  // Of another computer.
  parts: id === "a" ? [{ type: "tool", callId: "far", name: "folder_edit", input: { folder: 0, path: "elsewhere.md", before: "a", after: "b" }, state: "output-available", output: { text: "Changed." } }] : [],
  responses: [{ runId: "earlier-" + id, model: "m" }], run: { id, at: 0, cursor: 0, state: "over" },
});
const initial: Conversation = {
  id: "chat", title: "Notes", createdAt: 1, updatedAt: 6, chosen: {},
  messages: [user("other", null, 1), reply("old", "other", 2), user("first", null, 3), reply("a", "first", 4),
    user("second", "a", 5), reply("b", "second", 6)],
};

async function saved(partial?: { verified: boolean }) {
  const disk = memoryStorage();
  const device = memoryStorage();
  const messages = initial.messages.map((m): Message => m.id === "b" && partial ? {
    ...m, parts: [{ type: "tool", callId: "sort", name: "folder_move", state: "output-error", error: "refused",
      input: { folder: 0, moves: ["a", "b", "c"].map((from) => ({ from, to: "out/" + from })) },
      output: { text: "Could not verify the complete plan." } }],
  } : m);
  for (const item of recordsOf({ ...initial, messages })) await disk.write(item);
  let revision = 8;
  const storage: ChatStorage = { ...disk, heads: async () => (await disk.heads()).map((head) => ({ ...head, state: revision })) };
  const service = fakeService({ chats: storage, answer: () => ({ text: "done" }) });
  const host = sampleFolders();
  const order: string[] = [];
  let waiting = false;
  let offline = false;
  let pristine = true;
  let locked = false;
  let review = false;
  let receipt = "";
  let stop = "";
  let branch: string[] = [];
  let before = () => {};
  let after = () => {};
  const original = host.control;
  host.control = async (account, request) => {
    const { action, phase, data } = JSON.parse(request);
    if (action === "preview" && partial) return JSON.stringify([
      ...(partial.verified ? [{ path: "out/a", grant: "workshop", steps: ["sort"], moves: [["sort", "out/a"]], kept: false, created: false }] : []),
      { path: "out/c", steps: ["sort"], untouched: true },
    ]);
    if (action === "recovery" && locked) throw new Error("Keychain locked");
    if (action === "recovery") return JSON.stringify({
      backups: review ? [{ chat: "chat", run: "r", step: "s", at: 101, path: "mine.md", grant: "workshop", folder: "/Samples/Workshop", waiting: false }] : [],
      rewinds: receipt ? { chat: JSON.parse(receipt) } : {},
      waiting: waiting ? { chat: ["mine.md"] } : {},
      review: review ? { chat: [{ path: "mine.md", run: "r", step: "s", at: 101 }] } : {},
    });
    if (action === "dismissBackup") {
      const { chat, run, step } = JSON.parse(request);
      if (chat !== "chat" || run !== "r" || step !== "s") throw new Error("Different copy");
      review = false;
      return "null";
    }
    if (action !== "rewind") return original(account, request);
    order.push(phase);
    if (phase === "prepare") {
      if (partial) {
        expect(data.approved).toEqual(partial.verified ? { sort: [{ grant: "workshop", path: "out/a", action: "back" }] } : {});
        expect(data.twice).toEqual([]);
      }
      branch = data.runs;
      receipt = request;
      before();
    }
    if (phase === "files" && offline) return receipt = JSON.stringify({ ...JSON.parse(receipt), phase: "paused", pristine, paused: ["drive.md"] });
    if (phase === "files" || phase === "endHere") {
      receipt = JSON.stringify({ ...JSON.parse(receipt), phase: "chat", paused: [], skipped: phase === "endHere" ? ["drive.md"] : ["changed.md"] });
      after();
    }
    if (phase === "draft") receipt = JSON.stringify({ ...JSON.parse(receipt), phase: "draft" });
    if (phase === stop) throw new Error("Power cut");
    if (phase === "done" || phase === "cancel") { receipt = ""; return "null"; }
    return receipt;
  };
  const open = async () => {
    const life = new AbortController();
    const editor = createEditor("account", host, () => false);
    const writing = createWriter("account", host, () => true, undefined, editor);
    const folders = createFolders("account", host, service.transport, () => true, undefined, undefined, undefined, writing);
    const state = signal<ChatState | undefined>(undefined);
    const engine = createChatEngine({ folders, storage, account: "account", transport: service.transport, device: memoryValues(), onChange: state.set });
    await Promise.all([engine.load(), engine.verify()]);
    engine.select("chat");
    await engine.readAll(["chat"]);
    let box: ReturnType<typeof createUnsent> | undefined;
    const leave = mount(() => {
      box = createUnsent({ engine, storage, device: Promise.resolve(device), loaded: Promise.resolve(), signal: life.signal,
        state: () => state() ?? engine.state(), open: () => true, modelFor: () => "m", takes: () => true, onLeft: () => {}, onHeld: () => {} });
      return null;
    });
    if (!box) throw new Error("No composer");
    const controls = editor.attach(engine, box, life.signal);
    if (locked) await expect(controls.recover()).rejects.toThrow("Keychain locked");
    else await controls.recover();
    await box.flush();
    const chat = () => {
      const item = engine.state().conversations.find((item) => item.id === "chat");
      if (!item) throw new Error("Missing chat");
      return item;
    };
    const close = async () => {
      life.abort();
      await box?.flush();
      leave();
      engine.dispose();
      await tick();
    };
    return { chat, engine, box, controls, close, folders, editor };
  };
  return { open, order, service, lock: (on: boolean) => { locked = on; }, offline: (untouched = true) => { offline = true; pristine = untouched; }, online: () => { offline = false; }, unplug: () => { waiting = true; }, reconnect: () => { waiting = false; review = true; }, branch: () => branch, crash: (at: string) => { stop = at; },
    changeAfterPause: () => { revision++; }, changeBefore: () => { before = () => { revision++; }; }, changeAfter: () => { after = () => { revision++; }; } };
}

test("a change is told by whole lines, with three around it", () => {
  const lines = (...all: string[]) => all.join("\n");
  expect(changeOf(lines("a", "b", "c", "d", "e", "f", "g", "h", "i"), lines("a", "b", "c", "d", "X", "Y", "f", "g", "h", "i")))
    .toEqual({ line: 5, above: ["b", "c", "d"], removed: ["e"], added: ["X", "Y"], below: ["f", "g", "h"] });
  expect(changeOf(lines("a", "a"), lines("a", "a", "a"))).toEqual({ line: 3, above: ["a", "a"], removed: [], added: ["a"], below: [] });
  expect(changeOf("a\n", "a")).toEqual({ line: 2, above: ["a"], removed: [""], added: [], below: [] });
});

test("return to before the first question, preserve versions, and wait for an explicit send", async () => {
  const data = await saved();
  const { engine, box, controls, chat, close } = await data.open();
  box.writeDraft((draft) => ({ ...draft, text: "unsent" }));
  expect(await controls.rewind("chat", "first", [])).toEqual(["changed.md", "elsewhere.md"]);
  expect(data.order).toEqual(["prepare", "files", "draft", "done"]);
  expect(data.branch()).toEqual(["a", "earlier-a", "b", "earlier-b"]);
  expect(activePath(chat())).toEqual([]);
  expect(chat().messages.length).toBe(6);
  expect(box.draft().text).toBe("first\n\nunsent");
  expect(data.service.requests.length).toBe(0);
  expect(engine.send({ text: "new version" }, "m")).toBe(true);
  const first = activePath(chat())[0];
  if (!first) throw new Error("Question missing");
  expect(first.parentId).toBe(null);
  expect(versionsOf(chat(), first).length).toBe(3);
  await close();
});

test("a revision change before the files cancels Rewind", async () => {
  const data = await saved();
  const { box, controls, chat, close } = await data.open();
  data.changeBefore();
  await expect(controls.rewind("chat", "second", [])).rejects.toThrow("changed");
  expect(data.order).toEqual(["prepare", "cancel"]);
  expect(activePath(chat()).length).toBe(4);
  expect(box.draft().text).toBe("");
  await close();
});

test("restart at the chat or draft boundary resumes once and never sends", async () => {
  for (const at of ["files", "draft", "done"]) {
    const data = await saved();
    const first = await data.open();
    first.box.writeDraft((draft) => ({ ...draft, text: "later" }));
    data.changeAfter();
    data.crash(at);
    await expect(first.controls.rewind("chat", "second", [])).rejects.toThrow("Power cut");
    expect(first.engine.send({ text: "blocked" }, "m")).toBe(false);
    await first.close();
    data.crash("");
    const resumed = await data.open();
    expect(resumed.controls.outcomes().get("chat")).toEqual(["changed.md"]);
    expect(activePath(resumed.chat()).map((m) => m.id)).toEqual(["first", "a"]);
    expect(resumed.chat().messages.length).toBe(6);
    expect(resumed.box.draft().text).toBe("second\n\nlater");
    expect(data.order.filter((stage) => stage === "files").length).toBe(1);
    expect(data.service.requests.length).toBe(0);
    await resumed.close();
  }
});

test("one that was held up goes on when it is asked to, and what this computer cannot put back is named", async () => {
  const data = await saved();
  const { box, controls, chat, close } = await data.open();
  expect(await controls.look("chat", "first")).toEqual([{ path: "elsewhere.md", created: false, kept: true }]);
  data.crash("draft");
  await expect(controls.rewind("chat", "first", [])).rejects.toThrow("Power cut");
  expect(controls.outcomes().get("chat")).toBe("stopped");
  data.crash("");
  await controls.again("chat");
  expect(controls.outcomes().get("chat")).toEqual(["changed.md", "elsewhere.md"]);
  expect(controls.pending().size).toBe(0);
  expect(activePath(chat())).toEqual([]);
  expect(box.draft().text).toBe("first");
  await close();
});

test("refresh retries waiting copies even with the switch off and dismisses only the chosen one", async () => {
  const data = await saved();
  data.unplug();
  const { controls, folders, close } = await data.open();
  expect(controls.waiting().get("chat")).toEqual(["mine.md"]);
  data.reconnect();
  await folders.refresh();
  expect(controls.waiting().size).toBe(0);
  expect(controls.review().get("chat")).toEqual([{ path: "mine.md", run: "r", step: "s", at: 101 }]);
  expect(controls.backups()).toEqual([{ chat: "chat", run: "r", step: "s", at: 101, path: "mine.md", grant: "workshop", folder: "/Samples/Workshop", waiting: false }]);
  await expect(controls.dismiss("chat", "r", "wrong")).rejects.toThrow("Different copy");
  expect(controls.review().size).toBe(1);
  await controls.dismiss("chat", "r", "s");
  expect(controls.review().size).toBe(0);
  expect(controls.backups().length).toBe(0);
  await close();
});

test("a paused drive releases sending and End here names the files left out", async () => {
  const data = await saved();
  data.offline();
  const { controls, editor, box, close } = await data.open();
  await controls.rewind("chat", "second", []);
  expect(controls.paused().get("chat")).toEqual(["drive.md"]);
  expect(editor.blocked("chat")).toBe(false);
  await controls.endHere("chat");
  expect(controls.paused().size).toBe(0);
  expect(controls.outcomes().get("chat")).toEqual(["drive.md"]);
  expect(box.draft().text).toBe("second");
  await close();
});

test("a paused first file cannot rewind a newer revision", async () => {
  const data = await saved();
  data.offline();
  const { controls, editor, chat, box, close } = await data.open();
  await controls.rewind("chat", "second", []);
  data.changeAfterPause();
  await controls.again("chat");
  expect(controls.outcomes().get("chat")).toBe("changed");
  expect(editor.blocked("chat")).toBe(false);
  expect(activePath(chat()).length).toBe(4);
  expect(box.draft().text).toBe("");
  expect(data.order).toEqual(["prepare", "files", "cancel"]);
  await close();
});

test("an unreadable first recovery is retried on folder refresh and foreground", async () => {
  for (const foreground of [true, false]) {
    const data = await saved();
    const first = await data.open();
    data.crash("files");
    await expect(first.controls.rewind("chat", "second", [])).rejects.toThrow("Power cut");
    await first.close();
    data.crash("");
    data.lock(true);
    const next = await data.open();
    data.lock(false);
    if (foreground) await Promise.all([next.editor.retry(true), next.folders.refresh()]);
    else await next.folders.refresh();
    expect(next.box.draft().text).toBe("second");
    expect(data.order).toEqual(["prepare", "files", "draft", "done"]);
    await next.close();
  }
});

test("a new question during a pause leaves the decision to the person, also on restart", async () => {
  for (const end of [false, true]) {
    const data = await saved();
    data.offline(end);
    const first = await data.open();
    await first.controls.rewind("chat", "second", []);
    expect(first.engine.send({ text: "another question" }, "m", "chat")).toBe(true);
    for (let i = 0; i < 200 && first.chat().messages.some((m) => m.role === "assistant" && m.status === "streaming"); i++) await tick();
    await first.engine.saved();
    const later = activePath(first.chat()).map((m) => m.id);
    expect(later.length).toBe(6);
    data.online();
    if (end) data.changeAfterPause();
    await first.editor.retry(true);
    await first.folders.refresh();
    expect(activePath(first.chat()).map((m) => m.id)).toEqual(later);
    expect(first.editor.blocked("chat")).toBe(false);
    expect(first.box.draft().text).toBe("");
    await first.close();
    const next = await data.open();
    expect(activePath(next.chat()).map((m) => m.id)).toEqual(later);
    expect(next.controls.paused().get("chat")).toEqual(["drive.md"]);
    expect(data.order).toEqual(["prepare", "files"]);
    if (end) await next.controls.endHere("chat");
    else await next.controls.again("chat");
    expect(activePath(next.chat()).map((m) => m.id)).toEqual(["first", "a"]);
    expect(next.chat().messages.length).toBe(8);
    expect(next.box.draft().text).toBe("second");
    expect(data.order).toEqual(["prepare", "files", end ? "endHere" : "files", "draft", "done"]);
    await next.close();
  }
});

test("a paused Rewind resumes on its own in an unchanged conversation", async () => {
  const data = await saved();
  data.offline(false);
  const { controls, folders, box, close } = await data.open();
  await controls.rewind("chat", "second", []);
  data.online();
  await folders.refresh();
  expect(controls.paused().size).toBe(0);
  expect(box.draft().text).toBe("second");
  await close();
});

test("Rewind asks again for a newly eligible file even in the same move step", () => {
  const first = { grant: "workshop", path: "out/a", steps: ["sort"], created: false, kept: false };
  const second = { ...first, path: "out/b" };
  const seen = [first, { ...second, kept: true }];
  expect(addsTo(seen, [first])).toBe(false);
  expect(addsTo(seen, [first, second])).toBe(true);
  expect(addsTo(seen, [{ ...first, grant: "other" }])).toBe(true);
  expect(addsTo(seen, [{ ...first, created: true }])).toBe(true);
});

test("Rewind names each unverified move and omits pairs never attempted", async () => {
  for (const verified of [true, false]) {
    const { controls, close } = await (await saved({ verified })).open();
    const files = await controls.look("chat", "second");
    expect(files.map(({ path, kept }) => [path, kept])).toEqual([["out/a", !verified], ["out/b", true]]);
    // It may have either name.
    expect(files.at(-1)?.former).toBe("b");
    await controls.rewind("chat", "second", files);
    await close();
  }
});

test("of the names that a moved file had, only the one it has now is a file that was left", () => {
  // A to T to B, and B to A: both stay.
  const names = [["b", "t", "a"], ["a", "b"]];
  expect(whereNow(["t", "a", "b", "other"], names)).toEqual(["a", "b", "other"]);
  // The last move went back, and the one before could not.
  expect(whereNow(["t"], names)).toEqual(["t"]);
  expect(whereNow(["a", "b"])).toEqual(["a", "b"]);
});
