import { expect, test } from "nsh/test";
import { sampleFolders } from "../demo/folders";
import { fromUtf8 } from "../service/bytes";
import { createChatEngine } from "./engine";
import { fakeService, idleService } from "./fake-service";
import { createWriter } from "./folder-create";
import { createFolders } from "./folder-read";
import { decodeMessage } from "./stored";
import { memoryValues } from "./storage";
import { ChatError, type FolderResult, type FolderStep, type Turn } from "./types";

const turn: Turn = { id: "run", model: "m", messages: [] };
const proposal = (path = "summary.md"): FolderStep => ({
  step: crypto.randomUUID(), name: "folder_create", remaining_ms: 120_000, input: { folder: 0, path, content: "A complete text." },
});
const wait = async (ready: () => boolean) => {
  for (let i = 0; i < 80 && !ready(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(ready()).toBe(true);
};

async function setup() {
  const files: Record<string, Uint8Array> = {};
  const host = sampleFolders(files);
  let read = true;
  let create = true;
  let pending = proposal();
  let polls = 0;
  const results: FolderResult[] = [];
  const transport = idleService({ folder: async (_run, _token, _signal, result) => {
    if (result) results.push(result);
    else polls++;
    return { pending };
  } });
  const restart = () => {
    const writing = createWriter("account", host, () => read && create);
    const folders = createFolders("account", host, transport, () => read, undefined, undefined, undefined, writing);
    return { folders, writing };
  };
  const { folders, writing } = restart();
  await folders.choose("chat", async () => true);
  return { files, folders, writing, restart, results, transport, pending, polls: () => polls, change: (step: FolderStep) => { pending = step; },
    batches: (a: boolean, b: boolean) => { read = a; create = b; } };
}

test("creation requires a packaged writer, both live batches and a run started with them", async () => {
  const { batches, folders, files, results } = await setup();
  const signal = new AbortController().signal;
  batches(false, true);
  await expect(folders.prepare("chat", turn)).rejects.toThrow("unavailable");
  batches(true, false);
  const folder = await folders.prepare("chat", turn);
  expect(folder?.batches).toEqual(["folder-read"]);
  await folders.answer("chat", turn.id, signal);
  batches(true, true);
  await folders.answer("chat", turn.id, signal);
  await expect(folders.prepare("chat", { ...turn, folder })).rejects.toThrow("unavailable");
  await folders.finish(turn.id);
  expect((await folders.prepare("chat", turn))?.batches).toEqual(["folder-read", "folder-create"]);
  batches(true, false);
  await folders.answer("chat", turn.id, signal);
  expect(Object.keys(files)).toEqual([]);
  expect(results).toEqual([]);
});

test("Auto by default, a lost result replays after restart, and the completed card opens the file", async () => {
  const { folders, files, transport, pending, results, restart, writing } = await setup();
  const signal = new AbortController().signal;
  await folders.prepare("chat", turn);
  const exchange = transport.folder;
  if (!exchange) throw new Error("No folder transport");
  transport.folder = async (...args) => {
    const answer = await exchange(...args);
    if (args[3]) throw new ChatError("network", "Lost result");
    return answer;
  };
  await expect(folders.answer("chat", turn.id, signal)).rejects.toThrow("Lost result");
  expect(writing.mode("chat")).toBe("auto");
  const { folders: next, writing: writer } = restart();
  transport.folder = exchange;
  await next.answer("chat", turn.id, signal);
  expect(results).toEqual([results[0], results[0]]);
  expect(results[0]?.text).toBe("Created.");
  expect(Object.keys(files)).toEqual(["summary.md"]);
  await next.finish(turn.id);
  const part = { type: "tool" as const, name: pending.name, callId: pending.step, input: pending.input };
  expect(writer.card("chat", turn.id, { ...part, state: "output-error" })).toBe(undefined);
  const card = writer.card("chat", turn.id, { ...part, state: "output-available" });
  if (!card) throw new Error("Missing card");
  expect(fromUtf8(await card.open())).toBe("A complete text.");
});

test("Manual carries over, shows every cell, renews, denies, and rechecks the same proposal on Allow", async () => {
  const { folders, writing, restart, change, files, results, polls } = await setup();
  const signal = new AbortController().signal;
  await writing.setMode("chat", "manual");
  expect(await restart().writing.setMode("next")).toBe("manual");
  await writing.setMode("next", "auto");
  expect(await writing.setMode("chat")).toBe("manual");
  await folders.prepare("chat", turn);
  const rows = [["Room", "Seats"], ["Studio", "12"]];
  change({ ...proposal(), remaining_ms: 250, input: { folder: 0, path: "plan.csv", rows } });
  const denied = folders.answer("chat", turn.id, signal);
  await wait(() => polls() > 1);
  expect(writing.questions()[0]?.rows).toEqual(rows);
  expect(Object.keys(files)).toEqual([]);
  writing.questions()[0]?.deny();
  await denied;
  expect(results[0]?.error).toBe("refused");
  const next = proposal();
  change(next);
  const stale = folders.answer("chat", turn.id, signal);
  await wait(() => writing.questions().length > 0);
  change({ ...next, input: { ...next.input, content: "Different text" } });
  writing.questions()[0]?.allow();
  await expect(stale).rejects.toThrow("no longer pending");
  expect(Object.keys(files)).toEqual([]);
  const allowed = folders.answer("chat", turn.id, signal);
  await wait(() => writing.questions().length > 0);
  expect(writing.questions()[0]?.content).toBe("Different text");
  writing.questions()[0]?.allow();
  await allowed;
  expect(results[1]?.text).toBe("Created.");
  expect(writing.questions()).toEqual([]);
});

test("revocation and Stop dismiss the question and make even a late Allow harmless", async () => {
  for (const stop of [true, false]) {
    const { folders, writing, files } = await setup();
    await writing.setMode("chat", "manual");
    await folders.prepare("chat", turn);
    const pending = folders.answer("chat", turn.id, new AbortController().signal).catch(() => {});
    await wait(() => writing.questions().length > 0);
    const question = writing.questions()[0];
    if (stop) await folders.finish(turn.id);
    else await folders.remove("chat", "workshop");
    question?.allow();
    await pending;
    expect(writing.questions()).toEqual([]);
    expect(Object.keys(files)).toEqual([]);
  }
});

test("Stop and expiry restore a finished write that the service never received", async () => {
  for (const stop of [true, false]) {
    const host = sampleFolders();
    const writing = createWriter("account", host, () => true);
    const service = fakeService({});
    const pending = proposal();
    let sent = false;
    service.transport.folder = async (_run, _token, _signal, result) => {
      if (!result) return { pending };
      sent = true;
      throw new ChatError("network", "Lost");
    };
    const folders = createFolders("account", host, service.transport, () => true, undefined, undefined, undefined, writing);
    const engine = createChatEngine({ transport: service.transport, storage: service.storage, folders, account: "account", device: memoryValues(), onChange: () => {}, retryDelay: () => 20 });
    await Promise.all([engine.verify(), engine.load()]);
    const chat = engine.state().selectedId;
    await folders.choose(chat, async () => true);
    engine.send({ text: "Save it" }, "m");
    await wait(() => service.requests.length === 1);
    const run = service.requests[0];
    if (!run) throw new Error("Missing run");
    run.push({ type: "tool", call_id: pending.step, name: pending.name, input: pending.input });
    await wait(() => sent);
    if (stop) engine.stop(chat);
    else {
      service.transport.folder = async () => { throw new ChatError("notFound", "Expired"); };
      run.fail({ kind: "timeout", message: "Expired" });
    }
    await wait(() => engine.state().conversations.some((c) => c.messages.some((m) => m.role === "assistant" && m.run.state === "over"
      && m.parts.some((p) => p.type === "tool" && p.state === "output-available" && p.output?.text === "Created."))));
    await engine.saved();
    const id = run.turn.store?.reply.id;
    const record = id && await service.storage.record(chat, id);
    if (!record) throw new Error("Missing stored reply");
    const part = decodeMessage(record.data).parts.at(-1);
    expect(part?.type === "tool" && part.output?.text).toBe("Created.");
    expect(service.refused).toEqual([]);
    engine.dispose();
  }
});

test("a context refusal after dispatch never reruns a write, even without its answer", async () => {
  for (const answered of [false, true]) {
    const service = fakeService({ answer: (turn) => turn.compaction ? { text: "Earlier summary" } : undefined });
    const engine = createChatEngine({ transport: service.transport, storage: service.storage, account: "account", device: memoryValues(), onChange: () => {}, contextLength: () => 1000 });
    await Promise.all([engine.verify(), engine.load()]);
    engine.send({ text: "Earlier" }, "m");
    await wait(() => service.requests.length === 1);
    const earlier = service.requests[0];
    if (!earlier) throw new Error("Missing first reply");
    earlier.push({ type: "text", text: "Details" }, { type: "finish", truncated: false });
    earlier.end("done", { inputTokens: 100, outputTokens: 100 });
    await wait(() => engine.state().conversations.some((c) => c.messages.some((m) => m.role === "assistant" && m.status === "done")));
    engine.send({ text: "Save it" }, "m");
    await wait(() => service.requests.length === 2);
    const run = service.requests[1];
    if (!run) throw new Error("Missing run");
    const pending = proposal();
    run.push({ type: "tool", call_id: pending.step, name: pending.name, input: pending.input });
    if (answered) run.push({ type: "tool_output", text: "Created." }, { type: "tool_result" });
    run.fail({ kind: "contextTooLong", message: "Full" });
    await wait(() => engine.state().conversations.some((c) => c.compactions?.some((m) => m.status === "done")));
    await engine.saved();
    expect(service.requests.map((r) => Boolean(r.turn.compaction))).toEqual([false, false, true]);
    engine.dispose();
  }
});
