import { expect, test } from "nsh/test";
import { compactionBelow } from "./compaction";
import { createChatEngine } from "./engine";
import { idleService } from "./idle-service";
import { beginRun } from "./reply";
import { memoryStorage, memoryValues } from "./storage";
import { encode, encodeMessage, recordsOf } from "./stored";
import { activePath, shellOf, textOf } from "./tree";
import { ChatError, type AssistantMessage, type Conversation, type Message, type RunEvent, type Turn } from "./types";
import { contextOf } from "./wire";

const settle = () => new Promise((resolve) => setTimeout(resolve, 15));
const question = (n: number): Message => ({ role: "user", id: `q${n}`, parentId: n > 1 ? `a${n - 1}` : null, createdAt: n * 10, parts: [{ type: "text", text: `Question ${n}` }] });
/** A reply, up to which the chat has `tokens`. */
const answer = (n: number, tokens: number): AssistantMessage => ({
  role: "assistant", id: `a${n}`, parentId: `q${n}`, createdAt: n * 10 + 1, model: "m", status: "done", parts: [{ type: "text", text: `Answer ${n}` }],
  responses: [{ runId: `r${n}`, model: "m", usage: { inputTokens: tokens - 10, outputTokens: 10 } }], run: { id: `r${n}`, cursor: 1, at: 1, state: "over" },
});
const chatWith = (...tokens: number[]): Conversation => ({
  id: "chat", title: "Long", createdAt: 1, updatedAt: 1, chosen: {}, messages: tokens.flatMap((count, at) => [question(at + 1), answer(at + 1, count)]),
});

/** `reply` says how a run ends: with so many tokens, or refused. */
async function start(chat: Conversation, reply: (turn: Turn) => number | "tooLong") {
  const storage = memoryStorage();
  for (const record of recordsOf(chat)) await storage.write(record);
  const turns: Turn[] = [];
  const ends = new Map<string, number>();
  const transport = idleService({
    async start(turn) {
      turns.push(turn);
      const tokens = reply(turn);
      if (tokens === "tooLong") throw new ChatError("contextTooLong", "Too long.");
      ends.set(turn.id, tokens);
      const { chat: id, records, reply: { id: replyId, parentId, createdAt, baseRevision } } = turn.store!;
      for (const record of records) await storage.write(record);
      const blank: AssistantMessage = { ...answer(0, 0), id: replyId, parentId, createdAt, parts: [], responses: [], compaction: turn.compaction || undefined };
      await storage.write({ chat: id, id: replyId, revision: baseRevision + 1, data: encodeMessage(beginRun(blank, { id: turn.id, startedAt: 1 })) });
      return { startedAt: 1, created: true };
    },
    async *follow(id) {
      const events: RunEvent["event"][] = [
        { type: "text", text: `Written ${turns.findIndex((turn) => turn.id === id)}` }, { type: "finish", truncated: false },
        { type: "end", state: "done", usage: { inputTokens: ends.get(id)! - 10, outputTokens: 10 } },
      ];
      for (const [at, event] of events.entries()) yield { cursor: at + 1, at: 100, event };
    },
  });
  let time = 1000;
  const engine = createChatEngine({ transport, storage, account: "account", device: memoryValues(), onChange: () => {}, contextLength: () => 1000, now: () => time++ });
  await Promise.all([engine.verify(), engine.load()]);
  engine.select("chat");
  await engine.readAll(["chat"]);
  return { engine, storage, turns, now: () => engine.state().conversations.find(({ id }) => id === "chat")! };
}
const sent = (turn: Turn) => contextOf(turn).map(({ content }) => content);

test("a chat that gets long is summarised but for its last two questions, and models then read the summary", async () => {
  const { engine, turns, now } = await start(chatWith(200, 400, 700), (turn) => turn.compaction ? 410 : 800);
  engine.send({ text: "Question 4" }, "m");
  await settle();
  expect(turns.map(({ compaction }) => Boolean(compaction))).toEqual([false, true]);
  expect([turns[1]!.store?.reply.parentId, turns[1]!.store?.deleteAt, sent(turns[1]!)]).toEqual(["a2", undefined, ["Question 1", "Answer 1", "Question 2", "Answer 2"]]);
  expect([activePath(now()).length, textOf(compactionBelow(now(), "a2")!)]).toEqual([8, "Written 1"]);
  engine.send({ text: "Question 5" }, "m");
  await settle();
  expect(sent(turns[2]!)).toEqual([
    "Summary of the earlier conversation:\n\nWritten 1\n\nThe conversation goes on with this message:\n\nQuestion 3", "Answer 3", "Question 4", "Written 0", "Question 5",
  ]);
});

test("a chat that stays full is summarised again only once enough is new", async () => {
  const replies = [770, 760, 800];
  const { engine, turns } = await start(chatWith(600, 640, 680), (turn) => turn.compaction ? 610 : replies.shift()!);
  for (const n of [4, 5, 6]) {
    engine.send({ text: `Question ${n}` }, "m");
    await settle();
  }
  // Up to the third reply only 40 of 1000 tokens are new, up to the fourth 130.
  expect(turns.map((turn) => turn.compaction && turn.store!.reply.parentId)).toEqual([undefined, "a2", undefined, undefined, turns[0]!.store!.reply.id]);
});

test("a question the model refused as too long is sent again once enough is summarised", async () => {
  const { engine, turns, now } = await start(chatWith(600, 1200, 1800, 2400), (turn) => turn.compaction ? 610 : (turn.summary && turn.messages[0]!.id === "q4") ? 700 : "tooLong");
  engine.send({ text: "Question 5" }, "m");
  await settle();
  expect(turns.map((turn) => turn.compaction ? `to ${turn.store!.reply.parentId}` : `from ${turn.messages[0]!.id}`)).toEqual(["from q1", "to a1", "from q2", "to a2", "from q3", "to a3", "from q4"]);
  const reply = activePath(now()).at(-1) as AssistantMessage;
  expect([reply.status, reply.error, reply.responses.length, activePath(now()).length]).toEqual(["done", undefined, 1, 10]);
});

test("when nothing can be summarised the refusal stays", async () => {
  const { engine, turns, now } = await start(chatWith(990), () => "tooLong");
  engine.send({ text: "Question 2" }, "m");
  await settle();
  expect([turns.length, (activePath(now()).at(-1) as AssistantMessage).error?.kind]).toEqual([1, "contextTooLong"]);
});

test("what another device deleted meanwhile is never summarised", async () => {
  const { engine, storage, turns, now } = await start(chatWith(200, 400, 700), () => 800);
  await storage.write({ chat: "chat", id: "q1", revision: 2, data: encode({ role: "user", id: "q1", parentId: null, createdAt: 10, erased: true }) });
  engine.send({ text: "Question 4" }, "m");
  await settle();
  expect([turns.some(({ compaction }) => compaction), now().messages[0]!.erased, compactionBelow(now(), "a2")?.status]).toEqual([false, true, undefined]);
  engine.send({ text: "Question 5" }, "m");
  await settle();
  expect(sent(turns.find(({ compaction }) => compaction)!).includes("Question 1")).toBe(false);
});

test("a summary goes with any message it holds, and into a chat made from this one", async () => {
  const { engine, storage, now } = await start(chatWith(200, 400, 700), (turn) => turn.compaction ? 410 : 800);
  engine.send({ text: "Question 4" }, "m");
  await settle();
  engine.branch("a3", "Copy");
  await engine.saved();
  const copy = engine.state().conversations.find(({ title }) => title === "Copy")!;
  expect(textOf(compactionBelow(copy, activePath(copy)[3]!.id)!)).toBe("Written 1");
  expect((await storage.records([copy.id])).filter(({ data }) => data.includes('"role":"compaction"')).length).toBe(1);
  engine.select("chat");
  await engine.erase("q1", false);
  expect(compactionBelow(now(), "a2")).toBe(undefined);
});

test("the summary stands before the question's own words, and alone when that question was deleted", () => {
  const image: Message = { ...question(3), parts: [{ type: "image", id: "i", name: "plan.png", dataUrl: "data:," }, { type: "text", text: "This one?" }] };
  expect(contextOf({ messages: [image], summary: "S" })).toEqual([{ role: "user", content: [
    { type: "text", text: "Image: plan.png" }, { type: "image_url", image_url: { url: "data:," } },
    { type: "text", text: "Summary of the earlier conversation:\n\nS\n\nThe conversation goes on with this message:\n\nThis one?" },
  ] }]);
  expect(contextOf({ messages: [shellOf(question(3)), answer(3, 1), question(4)], summary: "S" })).toEqual([
    { role: "user", content: "Summary of the earlier conversation:\n\nS" }, { role: "assistant", content: "Answer 3" }, { role: "user", content: "Question 4" },
  ]);
});
