import { signal } from "nsh";
import { expect, test } from "nsh/test";
import { createNextQuestions, isNextAsk, questionsIn } from "./next-questions";
import { type AssistantMessage, type Conversation, ChatError, type ReplyEvent, type Turn, type UserMessage, type Verification } from "./engine/types";

const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

const question = (id: string, text: string, parentId: string | null = null): UserMessage => ({ role: "user", id, parentId, createdAt: 1, parts: [{ type: "text", text }] });
const reply = (id: string, parentId: string, change: Partial<AssistantMessage> = {}): AssistantMessage => ({
  role: "assistant", id, parentId, createdAt: 2, model: "model", status: "done", parts: [{ type: "text", text: "The moon pulls the water." }], responses: [],
  run: { id: `run-${id}`, cursor: 1, at: 2, state: "over" }, ...change,
});
const written = (message: AssistantMessage): AssistantMessage => ({ ...message, status: "streaming", run: { ...message.run, state: "open" } });
const chatOf = (messages: Conversation["messages"], change: Partial<Conversation> = {}): Conversation => ({ id: "chat", title: "", createdAt: 0, updatedAt: 0, messages, chosen: {}, ...change });

const ANSWER: ReplyEvent[] = [{ type: "text", text: "And at new moon?\nWhy twice " }, { type: "text", text: "a day?" }, { type: "finish", truncated: false }, { type: "receipt", receipt: {} }, { type: "end", state: "done" }];

function setup({ events = ANSWER, checked = { state: "verified" }, refused, ...change }: { events?: readonly ReplyEvent[]; checked?: Verification; refused?: boolean } & Partial<Conversation> = {}) {
  const first = [question("q", "Why are there tides?"), reply("r", "q")] as const;
  const chat = signal(chatOf([first[0], written(first[1])], change));
  const state = { on: signal(true), open: signal(true), goesOn: signal(false) };
  const turns: Turn[] = [];
  const cancelled: string[] = [];
  /** Lets the model go on, where a test holds it. */
  let go = () => {};
  const held = { now: false };
  const next = createNextQuestions({
    chat, on: state.on, open: state.open, goesOn: state.goesOn, least: () => "none",
    transport: {
      start: async (asked) => { turns.push(asked); if (refused) throw new ChatError("rateLimit", "No."); return { startedAt: 0, created: true }; },
      async *follow() {
        if (held.now) await new Promise<void>((resolve) => { go = resolve; });
        for (const [index, event] of events.entries()) yield { cursor: index + 1, at: 0, event };
      },
      check: async () => checked,
      cancel: async (id) => { cancelled.push(id); },
    },
  });
  next.inView.set(true);
  const end = async (change: Partial<AssistantMessage> = {}) => { chat.set({ ...chat(), messages: [first[0], { ...first[1], ...change }] }); await turn(); };
  return { chat, state, turns, cancelled, held, next, end, go: async () => { go(); await turn(); } };
}

test("a reply that ends here gets up to three questions, by a short run that is not stored", async () => {
  const { next, turns, cancelled, end } = setup();
  await turn();
  expect(turns).toEqual([]);
  await end();
  expect(next.of("r")).toEqual(["And at new moon?", "Why twice a day?"]);
  expect([turns.length, cancelled]).toEqual([1, []]);
  const [asked] = turns;
  expect([asked!.store, asked!.title, asked!.search, asked!.computer, asked!.thinking, isNextAsk(asked!.instructions)]).toEqual([undefined, undefined, undefined, undefined, "none", true]);
  expect(asked!.messages.length).toBe(1);
});

test("of a long exchange the model reads the beginning of the question and the end of the answer", async () => {
  const { chat, turns } = setup();
  chat.set({ ...chat(), messages: [question("q", `first ${"a".repeat(50_000)}`), chat().messages[1]!] });
  const text = `${"b".repeat(50_000)}😀${"c".repeat(1799)}`;
  chat.set({ ...chat(), messages: [chat().messages[0]!, reply("r", "q", { parts: [{ type: "text", text }] })] });
  await turn();
  const sent = (turns[0]!.messages[0]!.parts[0] as { text: string }).text;
  expect(sent.length).toBeLessThan(2600);
  expect([sent.includes("first a"), sent.endsWith("c"), sent.includes("b"), /[\ud800-\udfff]/.test(sent)]).toEqual([true, true, false, false]);
});

test("none are asked for where they are not wanted", async () => {
  const cases: [string, (all: ReturnType<typeof setup>) => void, Partial<AssistantMessage>?, Partial<Conversation>?][] = [
    ["a temporary chat", () => {}, {}, { temporary: true }],
    ["off", ({ state }) => state.on.set(false)],
    ["out of sight", ({ state }) => state.open.set(false)],
    ["another page", ({ next }) => next.inView.set(false)],
    ["something is written", ({ state }) => state.goesOn.set(true)],
    ["stopped", () => {}, { status: "stopped" }],
    ["cut off", () => {}, { truncated: true }],
    ["failed", () => {}, { status: "error", error: { kind: "service", message: "" } }],
  ];
  for (const [name, before, change, chat] of cases) {
    const all = setup(chat);
    before(all);
    await all.end(change);
    // Nor later.
    all.state.on.set(true); all.state.open.set(true); all.state.goesOn.set(false); all.next.inView.set(true);
    await turn();
    expect([name, all.turns.length, all.next.of("r")]).toEqual([name, 0, []]);
  }
});

test("a reply that was there already gets none", async () => {
  const { chat, turns } = setup();
  chat.set(chatOf([question("old", "Hello"), reply("before", "old")], { id: "other" }));
  await turn();
  expect(turns).toEqual([]);
});

test("the run is dropped as soon as the user goes on, and nothing shows later", async () => {
  const ways: [string, (all: ReturnType<typeof setup>) => void][] = [
    ["typed", ({ state }) => state.goesOn.set(true)],
    ["left the page", ({ next }) => next.inView.set(false)],
    ["sent", ({ chat }) => chat.set({ ...chat(), messages: [...chat().messages, question("q2", "More", "r")] })],
    ["another chat", ({ chat }) => chat.set(chatOf([], { id: "other" }))],
  ];
  for (const [name, leave] of ways) {
    const all = setup();
    all.held.now = true;
    await all.end();
    leave(all);
    await turn();
    expect([name, all.cancelled]).toEqual([name, [all.turns[0]!.id]]);
    await all.go();
    expect([name, all.next.of("r")]).toEqual([name, []]);
  }
});

test("they go with the next message, and do not come back", async () => {
  const { chat, next, end } = setup();
  await end();
  const before = chat();
  chat.set(chatOf([], { id: "other" }));
  await turn();
  chat.set(before);
  await turn();
  expect(next.of("r")).toEqual([]);
});

test("without a proof, or when anything fails, nothing shows and nothing is tried again", async () => {
  const without = (type: ReplyEvent["type"]) => ANSWER.filter((event) => event.type !== type);
  const cases: Parameters<typeof setup>[0][] = [
    { checked: { state: "failed" } }, { checked: { state: "unreachable" } }, { events: without("receipt") }, { events: without("end") }, { refused: true },
    { events: [...without("end"), { type: "end", state: "failed" }] }, { events: [{ type: "text", text: "NONE" }, ...ANSWER.slice(2)] },
  ];
  for (const options of cases) {
    const { next, turns, end } = setup(options);
    await end();
    await turn();
    expect([turns.length, next.of("r")]).toEqual([1, []]);
  }
});

test("a model that writes or thinks without end is stopped", async () => {
  for (const event of [{ type: "text", text: "x".repeat(900) }, { type: "reasoning", text: "x".repeat(5000) }] as const) {
    const { next, turns, cancelled, end } = setup({ events: [event, ...ANSWER] });
    await end();
    expect([cancelled, next.of("r")]).toEqual([[turns[0]!.id], []]);
  }
});

test("only short lines that ask something are taken from the answer", () => {
  expect(questionsIn("Here are three questions:\n1. \"One?\"\n- Two?\n• Two?\n\n“三个？”\nFour?")).toEqual(["One?", "Two?", "三个？"]);
  expect(questionsIn(`NONE\n${"long ".repeat(40)}\n3.5 percent of what?`)).toEqual(["3.5 percent of what?"]);
  expect(questionsIn("")).toEqual([]);
});
