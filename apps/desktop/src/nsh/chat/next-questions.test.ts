import { signal } from "nsh";
import { expect, test } from "nsh/test";
import { createNextQuestions, isNextAsk, questionsIn } from "./next-questions";
import { type AssistantMessage, type Conversation, ChatError, type Features, type ReplyEvent, type Turn, type UserMessage, type Verification } from "./engine/types";

const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

const question = (id: string, text: string, parentId: string | null = null): UserMessage => ({ role: "user", id, parentId, createdAt: 1, parts: [{ type: "text", text }] });
const reply = (id: string, parentId: string, change: Partial<AssistantMessage> = {}): AssistantMessage => ({
  role: "assistant", id, parentId, createdAt: 2, model: "model", status: "done", parts: [{ type: "text", text: "The moon pulls the water." }], responses: [],
  run: { id: `run-${id}`, cursor: 1, at: 2, state: "over" }, verification: { state: "verified" }, ...change,
});
const written = (message: AssistantMessage): AssistantMessage => ({ ...message, status: "streaming", verification: { state: "verifying" }, run: { ...message.run, state: "open" } });
const chatOf = (messages: Conversation["messages"], change: Partial<Conversation> = {}): Conversation => ({ id: "chat", title: "", createdAt: 0, updatedAt: 0, messages, chosen: {}, ...change });

const ANSWER: ReplyEvent[] = [{ type: "text", text: "And at new moon?\nWhy twice " }, { type: "text", text: "a day?" }, { type: "finish", truncated: false }, { type: "receipt", receipt: {} }, { type: "end", state: "done" }];

function setup({ events = ANSWER, checked = { state: "verified" }, refused, lost, limit = { maxSeconds: 60, maxBytes: 16384 }, ...change }: { events?: readonly ReplyEvent[]; checked?: Verification; refused?: boolean; lost?: boolean; limit?: Features["limit"] | null } & Partial<Conversation> = {}) {
  const first = [question("q", "Why are there tides?"), reply("r", "q")] as const;
  const chat = signal(chatOf([first[0], written(first[1])], change));
  const state = { on: signal(true), open: signal(true), goesOn: signal(false), files: signal(false) };
  const turns: Turn[] = [];
  const cancelled: string[] = [];
  /** Lets the model go on, where a test holds it. */
  let go = () => {};
  const held = { now: false };
  const next = createNextQuestions({
    chat, readsFiles: state.files, on: state.on, limit: () => limit ?? undefined, open: state.open, goesOn: state.goesOn, least: () => "none",
    transport: {
      start: async (asked) => { turns.push(asked); if (refused) throw new ChatError("rateLimit", "No."); return { startedAt: 0, created: true }; },
      async *follow() {
        if (held.now) await new Promise<void>((resolve) => { go = resolve; });
        for (const [index, event] of events.entries()) yield { cursor: index + 1, at: 0, event };
        if (lost) throw new ChatError("interrupted", "Lost.");
      },
      check: async () => checked,
      cancel: async (id) => { cancelled.push(id); },
    },
  });
  next.inView.set(true);
  const end = async (change: Partial<AssistantMessage> = {}) => { chat.set({ ...chat(), messages: [first[0], { ...first[1], ...change }] }); next.answered("chat", "r"); await turn(); };
  return { chat, state, turns, cancelled, held, next, end, go: async () => { go(); await turn(); } };
}

test("a reply that ends here gets up to three questions, by a short run that is not stored", async () => {
  const { next, turns, cancelled, end } = setup();
  await turn();
  expect(turns).toEqual([]);
  await end();
  expect(next.of("r")).toEqual(["And at new moon?", "Why twice a day?"]);
  expect([turns.length, cancelled, turns[0]!.limit]).toEqual([1, [], { seconds: 30, bytes: 8000, yields: true }]);
  const [asked] = turns;
  expect([asked!.store, asked!.title, asked!.search, asked!.computer, asked!.thinking, isNextAsk(asked!.instructions)]).toEqual([undefined, undefined, undefined, undefined, "none", true]);
  expect(asked!.messages.length).toBe(1);
});

test("of a long exchange the model reads the beginning of the question and the end of the answer", async () => {
  const { chat, next, turns } = setup();
  chat.set({ ...chat(), messages: [question("q", `first ${"a".repeat(50_000)}`), chat().messages[1]!] });
  const text = `${"b".repeat(50_000)}😀${"c".repeat(1799)}`;
  chat.set({ ...chat(), messages: [chat().messages[0]!, reply("r", "q", { parts: [{ type: "text", text }] })] });
  next.answered("chat", "r");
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
    ["a reply that is not proven", () => {}, { verification: { state: "failed" } }],
    ["a reply without a proof", () => {}, { verification: { state: "unproven" } }],
    ["a reply that could not be checked", () => {}, { verification: { state: "unreachable" } }],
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

test("only the device that sent the question asks", async () => {
  const { chat, turns } = setup();
  // The reply ends here too, but the message came from another device.
  chat.set({ ...chat(), messages: [question("q", "Why are there tides?"), reply("r", "q")] });
  await turn();
  expect(turns).toEqual([]);
});

test("they wait until the reply is proven", async () => {
  const { turns, next, end, chat } = setup();
  await end({ verification: { state: "verifying" } });
  expect(turns).toEqual([]);
  chat.set({ ...chat(), messages: [chat().messages[0]!, reply("r", "q")] });
  await turn();
  expect([turns.length, next.of("r").length]).toEqual([1, 2]);
});

test("a service that keeps to no limit is not asked", async () => {
  const { turns, end } = setup({ limit: null });
  await end();
  expect(turns).toEqual([]);
});

test("the model reads the user's own words, and an answer only where nothing else is in it", async () => {
  const sent = async (change: (all: ReturnType<typeof setup>) => void, answer: Partial<AssistantMessage> = {}) => {
    const all = setup();
    change(all);
    const [asked] = all.chat().messages;
    all.chat.set({ ...all.chat(), messages: [...all.chat().messages.slice(0, -1), reply("r", asked!.id === "q" ? "q" : "q2", { ...answer, parts: [...answer.parts ?? [], { type: "text", text: "> told before\n\nFrom the answer." }] })] });
    all.next.answered("chat", "r");
    await turn();
    return (all.turns[0]?.messages[0]!.parts[0] as { text: string } | undefined)?.text;
  };
  const asks = (...messages: UserMessage[]) => ({ chat }: ReturnType<typeof setup>) => chat.set({ ...chat(), messages: [...messages, chat().messages[1]!] });
  const quoting = await sent(asks(question("q", "> from a page\n\nWhat is that?")));
  expect([quoting!.includes("What is that?"), quoting!.includes("From the answer."), quoting!.includes("from a page"), quoting!.includes("told before")]).toEqual([true, true, false, false]);
  const file = { type: "file", id: "f", name: "a.txt", mediaType: "text/plain", size: 1, text: "secret" } as const;
  const others = [
    await sent(asks({ ...question("q", "What is that?"), parts: [file, { type: "text", text: "What is that?" }] })),
    await sent(({ state }) => state.files.set(true)),
    await sent(() => {}, { parts: [{ type: "search", query: "tides" }] }),
    await sent(() => {}, { parts: [{ type: "tool", callId: "c", name: "run_command", input: {}, state: "output-available" }] }),
  ];
  for (const text of others) expect([text!.startsWith("The user wrote:"), text!.includes("answer"), text!.includes("secret")]).toEqual([true, false, false]);
  expect(await sent(asks(question("q", "> from a page")))).toBe(undefined);
});

test("they go when the question or the reply is deleted", async () => {
  for (const gone of [0, 1]) {
    const { chat, next, end } = setup();
    await end();
    expect(next.of("r").length).toBe(2);
    chat.set({ ...chat(), messages: chat().messages.map((message, index) => index === gone ? { ...message, parts: [], erased: true } : message) });
    await turn();
    expect(next.of("r")).toEqual([]);
  }
});

test("one can be sent only where a message could be", async () => {
  const { next, state } = setup();
  expect(next.usable()).toBe(true);
  next.inView.set(false);
  expect(next.usable()).toBe(false);
  next.inView.set(true);
  state.open.set(false);
  expect(next.usable()).toBe(false);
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

test("when the connection breaks the run is stopped, and one that may not have begun is left to its limit", async () => {
  const broken = setup({ events: ANSWER.slice(0, 1), lost: true });
  await broken.end();
  expect([broken.cancelled, broken.next.of("r")]).toEqual([[broken.turns[0]!.id], []]);
  const unknown = setup({ refused: true });
  await unknown.end();
  expect(unknown.cancelled).toEqual([]);
});

test("an answer that the limit cut off is not used", async () => {
  const { next, end } = setup({ events: [ANSWER[0]!, { type: "finish", truncated: true }, { type: "receipt", receipt: {} }, { type: "end", state: "done" }] });
  await end();
  expect(next.of("r")).toEqual([]);
});

test("only short lines that ask something are taken from the answer", () => {
  expect(questionsIn("Here are three questions:\n1. \"One?\"\n- Two?\n• Two?\n\n“三个？”\nFour?")).toEqual(["One?", "Two?", "三个？"]);
  expect(questionsIn(`NONE\n${"long ".repeat(40)}\n3.5 percent of what?`)).toEqual(["3.5 percent of what?"]);
  expect(questionsIn("")).toEqual([]);
});
