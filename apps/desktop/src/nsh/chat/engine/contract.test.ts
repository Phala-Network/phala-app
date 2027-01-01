// Replays the samples the service is tested with: services/chat/fixtures.
import { expect, test } from "nsh/test";
import access from "../../../../../../services/chat/fixtures/access.json" with { type: "json" };
import computerRuns from "../../../../../../services/chat/fixtures/computer-runs.json" with { type: "json" };
import records from "../../../../../../services/chat/fixtures/records.json" with { type: "json" };
import pageRuns from "../../../../../../services/chat/fixtures/page-runs.json" with { type: "json" };
import researchRuns from "../../../../../../services/chat/fixtures/research-runs.json" with { type: "json" };
import runs from "../../../../../../services/chat/fixtures/runs.json" with { type: "json" };
import summaries from "../../../../../../services/chat/fixtures/summaries.json" with { type: "json" };
import { fromBase64 } from "../service/bytes";
import { accessSecret, holdKey } from "../service/keys";
import { createChatEngine } from "./engine";
import { idleService } from "./fake-service";
import { applyEvent, beginRun } from "./reply";
import { memoryStorage, memoryValues } from "./storage";
import { decode, decodeMessage, encode } from "./stored";
import type { AssistantMessage, Message, RunEvent } from "./types";
import { textOf } from "./tree";
import { contextOf } from "./wire";

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
/** What JSON keeps: members that are not set are not there. */
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

for (const run of [...runs, ...computerRuns, ...pageRuns, ...researchRuns]) {
  const record = run.record.value as unknown as AssistantMessage;
  const blank = { role: "assistant", id: record.id, parentId: record.parentId, createdAt: record.createdAt, model: run.model, status: "streaming", parts: [], responses: [], run: record.run } as AssistantMessage;
  const begun = beginRun(run.base ? run.base.value as unknown as AssistantMessage : blank, { id: run.run, startedAt: run.startedAt });
  const events = run.events as unknown as RunEvent[];
  test(`contract, ${run.name}: every way to follow gives the stored reply`, () => {
    expect(plain(events.reduce(applyEvent, begun))).toEqual(record);
    for (const { after, events: received } of run.follow) {
      const held = events.filter(({ cursor }) => cursor <= after).reduce(applyEvent, begun);
      expect(plain((received as unknown as RunEvent[]).reduce(applyEvent, held))).toEqual(record);
    }
  });

  test(`contract, ${run.name}: \`end\` alone makes the engine read the stored reply`, async () => {
    const storage = memoryStorage();
    const chat = "01941a00-0000-7000-8000-000000000002";
    const head = { title: "", createdAt: 1, updatedAt: 1, chosen: {}, unfinished: true };
    const user = { role: "user", id: record.parentId, parentId: null, createdAt: 1, parts: [{ type: "text", text: "Hi" }] };
    await storage.write({ chat, id: chat, revision: 1, data: encode(head) });
    await storage.write({ chat, id: user.id!, revision: 1, data: encode(user) });
    await storage.write({ chat, id: record.id, revision: 1, data: encode(begun) });
    const { event: end } = events.at(-1)!;
    const transport = idleService({
      start: async () => { throw new Error("Nothing starts here."); },
      async *follow(_id, after) {
        await storage.write({ chat, id: record.id, revision: 2, data: JSON.stringify(run.record) });
        yield { cursor: after + 1, at: record.run.at, event: end };
      },
    });
    const engine = createChatEngine({ transport, storage, account: "account", device: memoryValues(), onChange: () => {} });
    await Promise.all([engine.verify(), engine.load()]);
    await settle();
    await engine.saved();
    const shown = engine.state().conversations.find(({ id }) => id === chat)!;
    const proven = record.responses.every(({ receipt }) => receipt);
    expect(plain(shown.messages[1])).toEqual({ ...record, ...(proven && { verification: { state: "verified" } }) });
    // The check is saved with all the service wrote; nothing else writes the reply again.
    const stored = (await storage.record(chat, record.id))!;
    expect([stored.revision, decode(stored.data)]).toEqual([proven ? 3 : 2, plain(shown.messages[1])]);
    engine.dispose();
  });
}

for (const { name, instructions, summary, after, messages } of summaries) {
  test(`contract, ${name}: a request holds the summary and what follows it`, () => {
    expect(contextOf({ messages: after.map((value) => decodeMessage(encode(value))), summary, instructions: instructions ?? undefined })).toEqual(messages);
  });
}

test("contract: records are read, and written back without losing what this version does not know", async () => {
  const storage = memoryStorage();
  const account = "01941a00-0000-7000-8000-000000000001";
  for (const { chat, record, content } of records) {
    const { value } = content;
    await storage.write({ chat, id: record, revision: 1, data: JSON.stringify({ version: 1, value: { ...value, later: { kept: true } } }) });
  }
  const [image] = records[0]!.content.value.parts!;
  await storage.writeBlob(records[0]!.chat, (image as { id: string }).id, "data:image/png;base64,AAAA");
  const transport = idleService();
  const engine = createChatEngine({ transport, storage, account, device: memoryValues(), onChange: () => {} });
  await Promise.all([engine.verify(), engine.load()]);
  engine.setInstructions("Answer in French.");
  const { id } = engine.state().conversations.find(({ title }) => title === "A greeting")!;
  engine.select(id);
  await settle();
  engine.rename(id, "Renamed");
  await engine.saved();
  const changed: Record<string, object> = {
    "chat summary": { title: "Renamed", renamed: true }, reply: { verification: { state: "verified" } }, settings: { instructions: "Answer in French." },
  };
  for (const { name, chat, record, content } of records) {
    expect(decode((await storage.record(chat, record))!.data)).toEqual({ ...content.value, later: { kept: true }, ...changed[name] });
  }
  engine.dispose();
});

test("contract: the access secret is the one the service expects", async () => {
  const key = await holdKey(fromBase64(access.account_key), { vault: access.account, version: access.key_version });
  expect(await accessSecret(key)).toEqual({ secret: access.access_secret, verifier: access.access_verifier });
});

for (const { name, instructions, summary, after, messages } of summaries) {
  test(`contract, a summary: ${name}`, () => {
    expect(plain(contextOf({ messages: after as unknown as Message[], summary, instructions: instructions ?? undefined }))).toEqual(messages);
  });
}

test("contract: an event of a later kind is passed over, and the rest counts", () => {
  const reply = { role: "assistant", id: "a", parentId: "q", createdAt: 1, model: "m", status: "streaming", parts: [], responses: [], run: { id: "r", cursor: 0, at: 1, state: "open" } } as AssistantMessage;
  const events = [{ type: "text", text: "One" }, { type: "proposal", task: { title: "x" } }, { type: "text", text: " two" }, { type: "finish", truncated: false }, { type: "end", state: "done" }];
  const ended = (events.map((event, at) => ({ cursor: at + 1, at: at + 1, event })) as unknown as RunEvent[]).reduce(applyEvent, beginRun(reply, { id: "r", startedAt: 1 }));
  expect([textOf(ended), ended.status, ended.run.cursor, ended.parts.length]).toEqual(["One two", "done", 5, 1]);
});
