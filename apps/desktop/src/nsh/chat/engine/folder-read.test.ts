import { expect, test } from "nsh/test";
import { sampleFolders } from "../demo/folders";
import { zip } from "../documents/zip-fixture";
import { copyOnly } from "../service/service";
import { wired } from "../service/model-service";
import { vaultChats } from "../service/chats";
import { serviceTransport } from "../service/transport";
import { holdKey, newAccountKey } from "../service/keys";
import { fromUtf8, utf8 } from "../service/bytes";
import { createChatEngine } from "./engine";
import { fakeService, idleService } from "./fake-service";
import { createFolders } from "./folder-read";
import { documentCache, textSearch } from "./folder-text";
import { memoryValues } from "./storage";
import { ChatError, type FolderResult, type FolderStep, type Turn } from "./types";

const turn: Turn = { id: "run", messages: [], model: "m" };
const pick = async () => true;
const step = (path: string, name = "folder_read", more = {}): FolderStep => ({
  step: crypto.randomUUID(), remaining_ms: 120_000, name, input: { folder: 0, path, ...more },
});
const wait = async (ready: () => boolean) => {
  for (let i = 0; !ready() && i < 100; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  expect(ready()).toBe(true);
};

test("allow once, attach per chat, revoke locally and refuse a missing batch", async () => {
  let on = true;
  const folders = createFolders("account", sampleFolders(), idleService({ folder: async () => ({}) }), () => on);
  let asked = 0;
  const allow = async () => ++asked > 1;
  await folders.choose("a", allow);
  expect(folders.trusted().length).toBe(0);
  await folders.choose("a", allow);
  await folders.choose("b", allow);
  expect(asked).toBe(2);
  expect(folders.selected("b")[0]?.name).toBe("Workshop");
  await folders.remove("b", "workshop");
  expect(await folders.prepare("b", turn)).toBe(undefined);
  await expect(folders.prepare("a", turn, true)).rejects.toThrow("unavailable");
  const folder = await folders.prepare("a", turn);
  expect(folder?.names).toEqual(["Workshop"]);
  expect(JSON.stringify(folder).includes("/Samples")).toBe(false);
  on = false;
  await expect(folders.prepare("a", turn)).rejects.toThrow("unavailable");
  await folders.forget("workshop");
  expect(folders.trusted().length).toBe(0);
  await expect(folders.prepare("a", { ...turn, folder })).rejects.toThrow("unavailable");
});

test("forgetting a folder blocks the next turn and reads from the old session", async () => {
  const results: FolderResult[] = [];
  const folders = createFolders("account", sampleFolders(), idleService({ folder: async (_run, _token, _signal, result) => {
    if (result) results.push(result);
    return { pending: step("agenda.md") };
  } }), () => true);
  const signal = new AbortController().signal;
  await folders.choose("chat", pick);
  await folders.prepare("chat", turn);
  await folders.answer("chat", turn.id, signal);
  expect(results[0]?.text).toContain("Thursday");
  await folders.forget("workshop");
  expect(await folders.prepare("chat", { ...turn, id: "next" })).toBe(undefined);
  await folders.answer("chat", turn.id, signal);
  expect(results[1]?.error).toBe("refused");
  expect(results[1]?.text).not.toContain("Thursday");
});

test("the document readers handle folder data and text search returns matching lines", async () => {
  const host = sampleFolders({
    "agenda.md": utf8("Thursday"),
    "schedule.csv": utf8("room,seats\nStudio,12"),
    "note.txt": utf8("hello"),
    "word.docx": zip({ "word/document.xml": "<w:p><w:r><w:t>Thursday</w:t></w:r></w:p>" }),
    "costs.xlsx": zip({
      "xl/workbook.xml": '<sheets><sheet name="Costs" r:id="r0"/></sheets>',
      "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="r0" Type="http://x/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
      "xl/worksheets/sheet1.xml": '<row><c r="A1"><v>420</v></c></row>',
    }),
    "dates.pdf": utf8("%PDF"),
    "big.txt": utf8("好".repeat(40_000)),
  });
  let pending = step("");
  const results: FolderResult[] = [];
  const transport = idleService({ folder: async (_run, _token, _signal, result) => {
    if (result) results.push(result);
    return { pending };
  } });
  const folders = createFolders("account", host, transport, () => true, async () => ({ pages: ["Thursday"], of: 1 }));
  await folders.choose("chat", pick);
  await folders.prepare("chat", turn);
  const ask = async (request: FolderStep) => {
    pending = request;
    await folders.answer("chat", "run", new AbortController().signal);
    const result = results.at(-1);
    if (result?.step !== request.step) throw new Error("No answer");
    return result;
  };
  for (const [path, expected] of Object.entries({ "agenda.md":"Thursday", "schedule.csv":"Studio", "note.txt":"hello", "word.docx":"Thursday", "costs.xlsx":"420", "dates.pdf":"Thursday" })) {
    expect((await ask(step(path))).text).toContain(expected);
  }
  expect((await ask(step("", "folder_search", { by: "text", query: "thuRsDAY" }))).text).toBe('agenda.md {"start":1} | Thursday\nword.docx {"start":1} | Thursday\ndates.pdf {"page":1,"start":1} | Thursday');
  expect((await ask(step("", "folder_search", { by: "name", query: "costs" }))).text).toBe("costs.xlsx");
  const big = (await ask(step("big.txt"))).text;
  expect(utf8(JSON.stringify(big)).length <= 32768).toBe(true);
  expect(big).toContain("Partial");
  expect((await ask(step("note.txt", "folder_write"))).error).toBe("invalid");
});

test("a hint fetches the real step, a lost submission reuses the journal, and the model can reply", async () => {
  const service = fakeService({});
  const pending = step("agenda.md");
  const results: FolderResult[] = [];
  const host = sampleFolders();
  let reads = 0;
  const transport = service.transport;
  transport.folder = async (_run, _token, _signal, result) => {
    if (!result) return { pending };
    results.push(result);
    if (results.length === 1) throw new ChatError("interrupted", "Lost");
    return {};
  };
  const folders = createFolders("account", { ...host, read: (...args) => { reads++; return host.read(...args); } }, transport, () => true);
  const engine = createChatEngine({
    transport, storage: service.storage, account: "account", folders, device: memoryValues(), onChange: () => {}, retryDelay: () => 1, searches: () => true,
  });
  await Promise.all([engine.verify(), engine.load()]);
  const chat = engine.state().selectedId;
  await folders.choose(chat, pick);
  engine.setSearch(true);
  engine.send({ text: "When?", attachments: [] }, "m");
  await wait(() => service.requests.length === 1);
  const run = service.requests[0];
  if (!run) throw new Error("Missing run");
  expect(run.turn.folder?.batches).toEqual(["folder-read"]);
  expect(run.turn.computer).toBe(undefined);
  expect(run.turn.search).toBe(true);
  run.push({ type: "tool", call_id: pending.step, name: "folder_read", input: { path: "wrong.txt" } });
  await wait(() => results.length === 2);
  expect(reads).toBe(1);
  expect(results[0]?.text).toContain("Thursday");
  expect(results[1]).toEqual(results[0]);
  run.push({ type: "tool_output", text: "Thursday" }, { type: "tool_result" }, { type: "text", text: "Thursday." }, { type: "finish", truncated: false });
  run.end();
  await run.stored;
  await wait(() => engine.state().conversations.some((c) => c.messages.some((m) => m.role === "assistant" && m.status === "done")));
  engine.dispose();
});

test("on restart a saved step waits for features and uses the original local permission", async () => {
  const host = sampleFolders();
  const results: FolderResult[] = [];
  const transport = idleService({ folder: async (_run, _token, _signal, result) => {
    if (result) results.push(result);
    return { pending: step("agenda.md") };
  } });
  const first = createFolders("account", host, transport, () => true);
  await first.choose("chat", pick);
  await first.prepare("chat", turn);
  let enabled = false;
  const restarted = createFolders("account", host, transport, () => enabled, undefined, async () => { enabled = true; });
  await restarted.answer("chat", turn.id, new AbortController().signal);
  expect(results[0]?.text).toContain("Thursday");
  await restarted.finish(turn.id);
  await restarted.answer("chat", turn.id, new AbortController().signal);
  expect(results.length).toBe(1);
});

test("an expired step, a stopped run and a different chat never open a file", async () => {
  let reads = 0;
  const host = sampleFolders();
  const abort = new AbortController();
  const pending = step("agenda.md");
  const transport = idleService({ folder: async () => {
    if (pending.remaining_ms > 0) abort.abort();
    return { pending };
  } });
  const folders = createFolders("account", { ...host, read: (...args) => { reads++; return host.read(...args); } }, transport, () => true);
  await folders.choose("chat", pick);
  await folders.prepare("chat", turn);
  await folders.answer("elsewhere", turn.id, abort.signal);
  expect(abort.signal.aborted).toBe(false);
  pending.remaining_ms = 0;
  await folders.answer("chat", turn.id, abort.signal);
  pending.remaining_ms = 500;
  await folders.answer("chat", turn.id, abort.signal);
  expect(reads).toBe(0);
});

test("an older service refusing a folder never gets a second question without it", async () => {
  const asked: unknown[] = [];
  const service = wired(async (_method, _path, body) => {
    if (body) asked.push(JSON.parse(fromUtf8(body)).folder);
    return [400, { error: { kind: "invalidRequest", message: "unknown field" } }];
  });
  const key = await holdKey(newAccountKey(), { vault: crypto.randomUUID(), version: 1 });
  const unused = async (): Promise<never> => { throw new Error("Unused"); };
  const cipher = { sealRecord: unused, openRecord: unused, sealBlob: unused, openBlob: unused };
  const chats = vaultChats({ service, key, cipher, copy: memoryValues() });
  const transport = serviceTransport({
    service: copyOnly, inVault: service, chats, platform: { cipher, openChannel: () => { throw new Error("Unused"); }, refuteReceipt: unused },
  });
  const folder = { names: ["Workshop"], token: "d".repeat(64), batches: ["folder-read"] };
  const sending = transport.start({ ...turn, folder, links: ["https://example.com"] }, new AbortController().signal);
  await expect(sending).rejects.toThrow(transport.folder ? "refused the folder" : "cannot use folders");
  expect(asked).toEqual(transport.folder ? [folder] : []);
});

test("continuations cover a Unicode line once, detect changes across restart and refuse invalid positions", async () => {
  const original = '🦆"\t好'.repeat(7600);
  const files = { "long.txt": utf8(original + "\r\nend") };
  const host = sampleFolders(files);
  const results: FolderResult[] = [];
  let pending = step("long.txt");
  const transport = idleService({ folder: async (_run, _token, _signal, result) => {
    if (result) results.push(result);
    return { pending };
  } });
  let folders = createFolders("account", host, transport, () => true);
  await folders.choose("chat", pick);
  await folders.prepare("chat", turn);
  const read = async (args: object) => {
    pending = step("long.txt", "folder_read", args);
    await folders.answer("chat", turn.id, new AbortController().signal);
    const result = results.at(-1);
    if (result?.step !== pending.step) throw new Error("Missing result");
    expect(utf8(JSON.stringify(result.text)).length <= 32768).toBe(true);
    return result;
  };
  let next = { start: 1 };
  let text = "";
  for (let i = 0; i < 10 && next.start === 1; i++) {
    const part = await read({ ...next, length: 1 });
    const more = /with (\{.+\})\./.exec(part.text)?.[1];
    if (!more) throw new Error("Missing next range");
    expect(part.text).toContain("of 30400]");
    expect(Object.keys(part)).toEqual(["step", "text"]);
    text += part.text.split(" | ")[1];
    next = JSON.parse(more);
  }
  expect(text === original).toBe(true);
  expect(next).toEqual({ start: 2 });
  expect((await read(next)).text).toContain("2 | end");
  folders = createFolders("account", host, transport, () => true);
  files["long.txt"] = utf8(original + "\r\nnew");
  const changed = await read(next);
  expect(changed.text).toContain("File changed");
  expect(changed.text).toContain("2 | new");
  for (const args of [{ start: 0 }, { start: 3 }, { length: -1 }, { column: 0.5 }, { page: 1 }, { sheet: null }]) {
    expect((await read(args)).error).toBe("invalid");
  }
  files["long.txt"] = Uint8Array.of(0);
  const unreadable = await read({ start: 2 });
  expect(unreadable.error).toBe("refused");
  expect(unreadable.text).toContain("File changed");
});

test("one-based PDF and Excel ranges agree with text search and cache only unchanged bytes", async () => {
  const files = {
    "report.pdf": utf8("%PDF1"),
    "book.xlsx": zip({
      "xl/workbook.xml": '<sheets><sheet name="A" r:id="x"/><sheet name="B" r:id="y"/></sheets>',
      "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="x" Type="http://x/worksheet" Target="worksheets/first.xml"/><Relationship Id="y" Type="http://x/worksheet" Target="worksheets/second.xml"/></Relationships>',
      "xl/worksheets/first.xml": '<row><c r="A1"><v>420</v></c></row>',
      "xl/worksheets/second.xml": '<row><c r="A1"><v>350</v></c></row><row><c r="A2"><v>719</v></c></row>',
    }),
    "many.csv": utf8("row,price\n" + "item,$5\n".repeat(52)),
  };
  let parses = 0;
  const host = sampleFolders(files);
  let pending = step("");
  const results: FolderResult[] = [];
  const folders = createFolders("account", host, idleService({ folder: async (_run, _token, _signal, result) => {
    if (result) results.push(result);
    return { pending };
  } }), () => true, async () => {
    parses++;
    return { pages: ["first", "second\n🦆 719"], of: 2 };
  });
  await folders.choose("chat", pick);
  await folders.prepare("chat", turn);
  const ask = async (request: FolderStep) => {
    pending = request;
    await folders.answer("chat", turn.id, new AbortController().signal);
    const result = results.at(-1);
    if (result?.step !== pending.step) throw new Error("Missing result");
    return result.text;
  };
  const search = (query: string, offset = 0) => ask(step("", "folder_search", { query, offset, by: "text" }));
  const hits = await search("719");
  expect(hits).toContain('report.pdf {"page":2,"start":2,"column":3} | 🦆 719');
  expect(hits).toContain('book.xlsx {"sheet":2,"start":2} | 719');
  expect(await ask(step("book.xlsx", "folder_read", { sheet: 2, start: 2 }))).toContain("2 | 719");
  expect(await ask(step("report.pdf", "folder_read", { length: 1 }))).toContain('{"page":2,"start":1}');
  expect(await ask(step("report.pdf", "folder_read", { page: 2, start: 2, column: 3 }))).toContain("2:3 | 719");
  expect(parses).toBe(1);
  files["report.pdf"] = utf8("%PDF2");
  expect(await ask(step("report.pdf"))).toContain("File changed");
  expect(parses).toBe(2);
  expect(await search("$5")).toContain("offset 50");
  const tail = await search("$5", 50);
  expect(tail.split("\n").length).toBe(2);
  expect(tail).toContain('"start":53');
});

test("Stop closes folder access before confirmation, even after offline restart", async () => {
  const service = fakeService({});
  const device = memoryValues();
  const host = sampleFolders();
  const pending = step("agenda.md");
  const sent: FolderResult[] = [];
  const { transport } = service;
  let attempts = 0;
  transport.cancel = async () => { attempts++; throw new ChatError("network", "Offline"); };
  transport.folder = async (_run, _token, _signal, result) => {
    if (result) sent.push(result);
    return { pending };
  };
  const open = () => createFolders("account", host, transport, () => true);
  const folders = open();
  const engine = createChatEngine({ transport, storage: service.storage, account: "account", folders, device, onChange: () => {}, searches: () => false });
  await Promise.all([engine.verify(), engine.load()]);
  const chat = engine.state().selectedId;
  await folders.choose(chat, pick);
  engine.send({ text: "When?", attachments: [] }, "m");
  await wait(() => service.requests.length === 1);
  const request = service.requests[0];
  if (!request?.turn.folder) throw new Error("Missing request");
  engine.stop();
  await wait(() => attempts > 0);
  engine.dispose();
  const restarted = open();
  await restarted.refresh();
  await restarted.answer(chat, request.turn.id, new AbortController().signal);
  expect(sent).toEqual([]);
  expect(restarted.selected(chat).length).toBe(1);
});

test("a missing key blocks only attached chats and recovery always waits for the user", async () => {
  const host = sampleFolders();
  let blocked: string | undefined = "noKeyStore";
  let resets = 0;
  const folders = createFolders("a", { ...host, control: async (account, request) => {
    const { action, chat } = JSON.parse(request);
    if (action === "folders" && blocked) return JSON.stringify({ blocked, attached: chat === "bound" });
    if (action === "startOver") { resets++; blocked = undefined; return "null"; }
    return host.control(account, request);
  } }, idleService({ folder: async () => ({}) }), () => true);
  await folders.refresh();
  expect(folders.blocked()).toBe("noKeyStore");
  expect(await folders.prepare("plain", turn)).toBe(undefined);
  await expect(folders.prepare("bound", turn)).rejects.toThrow("key store");
  await folders.startOver();
  blocked = "lostKey";
  expect(await folders.prepare("plain", turn)).toBe(undefined);
  await expect(folders.prepare("bound", turn)).rejects.toThrow("key is missing");
  expect(resets).toBe(0);
  await folders.startOver();
  expect(resets).toBe(1);
  expect(folders.blocked()).toBe(undefined);
  expect(await folders.prepare("bound", turn)).toBe(undefined);
});

test("an in-flight parse cannot return or cache text after revocation or expiry", async () => {
  for (const reason of ["finish", "remove", "sign-out", "expiry"]) {
    const host = sampleFolders({ "report.pdf": utf8("%PDF") });
    const lifetime = new AbortController();
    let parsing = false;
    let release = () => {};
    const waitForRead = new Promise<void>((resolve) => { release = resolve; });
    const sent: FolderResult[] = [];
    const folders = createFolders("account", { ...host, async control(account, request) {
      const reply = await host.control(account, request);
      if (reason === "expiry" && JSON.parse(request).action === "resume") {
        return JSON.stringify({ ...JSON.parse(reply), expires: Date.now() + 80 });
      }
      return reply;
    } }, idleService({ folder: async (_run, _token, _signal, result) => {
      if (result) sent.push(result);
      return { pending: step("report.pdf") };
    } }), () => true, async () => {
      parsing = true;
      await waitForRead;
      return { pages: ["private"], of: 1 };
    }, undefined, lifetime.signal);
    await folders.choose("chat", pick);
    await folders.prepare("chat", turn);
    const answer = folders.answer("chat", turn.id, new AbortController().signal).catch(() => {});
    await wait(() => parsing);
    if (reason === "finish") await folders.finish(turn.id);
    else if (reason === "remove") await folders.remove("chat", "workshop");
    else if (reason === "sign-out") lifetime.abort();
    else await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    await answer;
    // Taken off, the service is told so and nothing else.
    expect(sent.map(({ text }) => text)).toEqual(reason === "remove" ? ["Folder access was removed. Do not retry."] : []);
  }
});

test("choosing another folder at a known path asks again", async () => {
  const host = sampleFolders();
  let moved = false;
  const folders = createFolders("a", { ...host, async control(account, request) {
    const reply = await host.control(account, request);
    if (!moved || JSON.parse(request).action !== "folders") return reply;
    return JSON.stringify([{ name: "Workshop", path: "/Samples/Workshop", id: "old", available: false, chats: ["one"] }]);
  } }, idleService({}), () => true);
  await folders.choose("one", pick);
  moved = true;
  let asked = 0;
  await folders.choose("two", async () => { asked++; return false; });
  expect(asked).toBe(1);
  expect(folders.selected("two")).toEqual([]);
});

test("Stop interrupts text search between hits in a file of short lines or one very long line", async () => {
  const query = "a".repeat(255) + "b";
  for (const middle of ["\n".repeat(100_000), "a".repeat(200_000)]) {
    const stop = new AbortController();
    const bytes = utf8("first " + query + "\n" + middle + "\nlast " + query);
    const doc = await documentCache().get("r", "file", "file.txt", bytes, stop.signal);
    const search = textSearch(query, 0);
    setTimeout(() => stop.abort(new Error("Stopped")));
    const work = search.add("file.txt", doc, () => stop.signal.throwIfAborted());
    await expect(work).rejects.toThrow("Stopped");
    expect(search.result(false)).toContain("first");
    expect(search.result(false).includes("last")).toBe(false);
  }
});

test("a match across slices of a long line keeps its Unicode column", async () => {
  const signal = new AbortController().signal;
  const bytes = utf8("🦆".repeat(16_380) + "Thursday");
  const doc = await documentCache().get("r", "file", "file.txt", bytes, signal);
  const search = textSearch("thursday", 0);
  await search.add("file.txt", doc, () => signal.throwIfAborted());
  expect(search.result(false)).toContain('file.txt {"start":1,"column":16381}');
});
