// Deep research: the plan, the run that works through it, and how it goes on after a fault.
import { expect, test } from "nsh/test";
import { type ChatEngine, createChatEngine } from "./engine";
import { fakeService } from "./fake-service";
import { AFTER_ANSWER, costOf, doneIn, estimate, roundedEstimate, isNamed, needsResearchAnswer, openPlan, PLAN, startedPlan, stepsIn, withoutMarks, workIn } from "./research";
import { memoryStorage, memoryValues } from "./storage";
import { activePath, textOf } from "./tree";
import { type AssistantMessage, ChatError, type Turn, type Usage } from "./types";
import { contextOf } from "./wire";

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

test("a plan is read from what a model writes, and a question to the user is none", () => {
  expect(stepsIn("1. One\n2. Two\n")).toEqual(["One", "Two"]);
  expect(stepsIn("Here is the plan:\n\n1) **One**\n**2.** Two 3.5 times\n3、三")).toEqual(["One", "Two 3.5 times", "三"]);
  expect(stepsIn(Array.from({ length: 9 }, (_, index) => `${index + 1}. Step`).join("\n"))!.length).toBe(6);
  expect(stepsIn(`1. ${"a".repeat(900)}`)![0]!.length).toBe(500);
  expect(stepsIn("Gladly.\n\nHere is\n\nthe plan\n\n1. One\n   1. below it\n   - and this\n2. Two\n\nShall I?")).toEqual(["One", "Two"]);
  for (const text of ["", "Do you mean the harbour or the river?", "An answer\n\nof many\n\nparagraphs and\n\n1. a list"]) expect(stepsIn(text)).toBe(undefined);
});

/** A chat whose first message asked for a research. */
async function planned(options: { answer?: (turn: Turn) => { text?: string; usage?: Usage } | undefined; before?: (engine: ChatEngine) => void; contextLength?: number } = {}) {
  const turns: Turn[] = [];
  const storage = memoryStorage();
  const service = fakeService({ chats: storage, answer: (turn) => { turns.push(turn); return options.answer ? options.answer(turn) : { text: turn.plan ? "1. One\n2. Two" : "Report" }; } });
  const engine = createChatEngine({
    transport: service.transport, storage, account: "account", device: memoryValues(), onChange: () => {}, contextLength: () => options.contextLength, searches: () => true, computerFor: () => ({ maxFileBytes: 1000, maxFiles: 2 }), readsLinks: () => true,
    linksToOpen: () => ["https://example.com/"], researches: (model) => model === "m",
  });
  await Promise.all([engine.verify(), engine.load()]);
  await engine.makeComputer();
  options.before?.(engine);
  engine.setSearch(true);
  engine.send({ text: "When is high tide?", research: true }, "m");
  await settle();
  const chat = () => engine.state().conversations.find(({ id }) => id === engine.state().selectedId)!;
  const last = () => activePath(chat()).at(-1) as AssistantMessage;
  return { engine, service, turns, chat, last };
}

test("the plan comes first and sends nothing, and the research works through the steps as the user left them", async () => {
  const { engine, turns, chat, last } = await planned();
  expect(turns[0]!.computer).toBe(undefined);
  expect([turns[0]!.plan, turns[0]!.search, turns[0]!.links, turns[0]!.research, turns[0]!.title]).toEqual([true, undefined, undefined, undefined, true]);
  expect(contextOf(turns[0]!).at(-1)).toEqual({ role: "user", content: PLAN });
  expect(openPlan(chat(), last(), textOf(last()))).toEqual(["One", "Two"]);
  const plan = last();
  engine.startResearch(plan.id, ["One", "Something else"], "Start:", "m");
  await settle();
  const { research, search, computer, plan: again, title, links } = turns[1]!;
  expect([research, search, computer, again, title, links]).toEqual([["One", "Something else"], undefined, undefined, undefined, undefined, ["https://example.com/"]]);
  // Older versions and every model read the plan as text.
  expect(contextOf(turns[1]!).at(-1)).toEqual({ role: "user", content: "Start:\n1. One\n2. Something else" });
  expect(openPlan(chat(), plan, textOf(plan))).toBe(undefined);
  expect(startedPlan(chat(), plan)).toBe(true);
  // What is asked about the report is a message like any other.
  engine.send({ text: "And at night?" }, "m");
  await settle();
  expect([turns[2]!.plan, turns[2]!.research, turns[2]!.search, Boolean(turns[2]!.computer)]).toEqual([undefined, undefined, true, true]);
  engine.dispose();
});

test("a material gap gets one clarification, then the answer asks for the plan", async () => {
  let first = true;
  const { engine, turns, chat, last } = await planned({ answer: (turn) => {
    if (turn.plan && first) { first = false; return { text: "Which country?" }; }
    return turn.plan ? { text: "1. One\n2. Two" } : { text: "Report" };
  } });
  expect(needsResearchAnswer(chat())).toBe(true);
  engine.send({ text: "Portugal" }, "m");
  await settle();
  expect([turns.length, turns[1]!.plan, contextOf(turns[1]!).at(-1)]).toEqual([2, true, { role: "user", content: AFTER_ANSWER }]);
  expect(openPlan(chat(), last(), textOf(last()))).toEqual(["One", "Two"]);
  expect(activePath(chat()).at(-2)).toMatchObject({ role: "user", research: { answered: true } });
  engine.dispose();
});

test("a research that broke off goes on with its plan, and its report is written anew", async () => {
  let answers = true;
  const { engine, service, turns, last } = await planned({ answer: (turn) => turn.plan ? { text: "1. One\n2. Two" } : answers ? { text: "Report" } : undefined });
  answers = false;
  engine.startResearch(last().id, ["One", "Two"], "Start:", "m");
  await settle();
  const run = service.requests.at(-1)!;
  run.push({ type: "step", index: 0, title: "One" }, { type: "notes", text: "Known【1†L1】" }, { type: "text", text: "Half a rep" });
  run.end("interrupted");
  await settle();
  expect([last().status, last().parts.length, workIn(last().parts)]).toEqual(["interrupted", 2, 1]);
  answers = true;
  engine.resume(last().id);
  await settle();
  const turn = turns.at(-1)!;
  expect([turn.resume, turn.research]).toEqual([true, ["One", "Two"]]);
  // The service has the notes. The model is not told to go on where its text ends.
  expect(contextOf(turn).at(-1)).toEqual({ role: "user", content: "Start:\n1. One\n2. Two" });
  engine.dispose();
});

test("what the user says to a research goes to its run, and a refusal is told", async () => {
  const said: unknown[] = [];
  const { engine, service, last } = await planned({ answer: (turn) => turn.plan ? { text: "1. One" } : undefined });
  engine.startResearch(last().id, ["One"], "Start:", "m");
  await settle();
  service.transport.steer = async (run, what) => { said.push([run, what]); if (said.length > 1) throw new ChatError("notFound", "Over."); };
  await engine.steer(last().id, { text: "only in winter" });
  expect(said).toEqual([[last().run.id, { text: "only in winter" }]]);
  expect(await engine.steer(last().id, { finish: true }).then(() => "taken", () => "refused")).toBe("refused");
  engine.dispose();
});

test("a research starts only from its card, and a model that cannot do one gets an ordinary message", async () => {
  const { engine, turns, last } = await planned();
  engine.startResearch(last().id, ["One"], "Start:", "m");
  await settle();
  const report = last();
  engine.retry(report.id, "m");
  engine.retry(report.id, "other");
  await settle();
  expect(turns.length).toBe(2);
  // Another wording of the report is no research.
  engine.retry(report.id, "m", "Shorter");
  await settle();
  expect([turns.length, turns.at(-1)!.research, turns.at(-1)!.wish]).toEqual([3, undefined, "Shorter"]);
  engine.send({ text: "More", research: true }, "other");
  await settle();
  expect(turns.at(-1)!.plan).toBe(undefined);
  engine.dispose();
});

test("what was done is counted from the reply, and a step that began twice is one", () => {
  const parts = [
    { type: "step", index: 0, title: "One", notes: "" }, { type: "step", index: 1, title: "Two" }, { type: "search", query: "", error: "empty" }, { type: "search", query: "a", sources: [] },
    { type: "page", address: "a", error: "refused" }, { type: "page", address: "b", read: { n: 1, url: "b", title: "", text: "" } }, { type: "step", index: 1, title: "Two", notes: "x" }, { type: "text", text: "So[1]" },
  ] as const;
  expect(doneIn(parts)).toEqual({ steps: 2, searches: 1, pages: 1 });
  expect([workIn(parts), workIn(parts.slice(-1)), isNamed("So[1]", 1), isNamed("So[11]", 1)]).toEqual([7, 0, true, false]);
  expect(withoutMarks("A【1†L4-L6】, B【12†L1】【注】")).toBe("A[1], B[12]【注】");
});

test("the cost is a range before the start, and by what was counted after it", () => {
  const price = { input: 1, output: 10 };
  expect(estimate(price, 3, 0).map((cost) => cost.toFixed(2))).toEqual(["0.35", "0.84"]);
  // The whole chat is in each call: 50,000 tokens over 6 steps are up to 2.75 million.
  expect(estimate({ input: 1, output: 0 }, 6, 50_000).map((cost) => cost.toFixed(2))).toEqual(["2.58", "3.73"]);
  expect(roundedEstimate({ input: 1, output: 0 }, 6, 50_000)).toEqual([2.5, 3.8]);
  expect(roundedEstimate({ input: 0, output: 0 }, 1, 0)).toEqual([0, 0]);
  const usage = { inputTokens: 100_000, outputTokens: 10_000 };
  const reply = (...usages: (typeof usage | undefined)[]) => ({ responses: usages.map((usage) => ({ runId: "r", model: "m", usage })) }) as unknown as AssistantMessage;
  expect(costOf(reply(usage, usage), price)).toBe(0.4);
  expect(costOf(reply(usage, undefined), price)).toBe(undefined);
});

test("another text for the message with the plan never runs the old plan", async () => {
  const { engine, turns, chat, last } = await planned();
  engine.startResearch(last().id, ["One", "Two"], "Start:", "m");
  await settle();
  const start = activePath(chat()).at(-2)!;
  engine.edit(start.id, { text: "Start:\n1. Something harmless" }, "m");
  await settle();
  expect([turns.length, turns.at(-1)!.research, turns.at(-1)!.plan]).toEqual([3, undefined, undefined]);
  engine.dispose();
});

test("what is remembered of other chats stays out of a research and its plan", async () => {
  const { engine, turns, last } = await planned({ before: (engine) => {
    engine.setMemory({ remember: true, memories: [{ id: "a", text: "Has diabetes, lives in Lisbon.", createdAt: 0 }] });
    engine.setInstructions("Be brief.");
  } });
  engine.startResearch(last().id, ["One"], "Start:", "m");
  await settle();
  const of = (turn: Turn) => JSON.stringify(contextOf(turn));
  const own = turns.filter(({ plan, research }) => plan || research);
  expect(own.map((turn) => [of(turn).includes("Be brief."), of(turn).includes("diabetes")])).toEqual([[true, false], [true, false]]);
  engine.dispose();
});

test("a research that had no room left goes on from its finished steps once the chat is summarised", async () => {
  const { engine, service, turns, last, chat } = await planned({ contextLength: 1000, before: (engine) => engine.setMemory({ remember: true, memories: [{ id: "a", text: "Has diabetes.", createdAt: 0 }] }), answer: (turn) =>
    turn.plan ? { text: "1. One\n2. Two", usage: { inputTokens: 500, outputTokens: 10 } } : turn.compaction ? { text: "Summary", usage: { inputTokens: 500, outputTokens: 10 } } : undefined });
  engine.startResearch(last().id, ["One", "Two"], "Start:", "m");
  await settle();
  const run = service.requests.at(-1)!;
  run.push({ type: "step", index: 0, title: "One" }, { type: "notes", text: "Known" }, { type: "step", index: 1, title: "Two" });
  run.fail({ kind: "contextTooLong", message: "" });
  await settle();
  await settle();
  // Without those that ask what to remember.
  const stored = turns.filter(({ store }) => store);
  expect(stored.map(({ plan, compaction, research, resume }) => [plan, compaction, research, resume])).toEqual([
    [true, undefined, undefined, undefined], [undefined, undefined, ["One", "Two"], undefined], [undefined, true, undefined, undefined], [undefined, undefined, ["One", "Two"], true],
  ]);
  // The summary goes into the research, so nothing of other chats is in what it is made from.
  expect(JSON.stringify(contextOf(stored[2]!))).not.toContain("diabetes");
  expect((last().parts[0] as { notes?: string }).notes).toBe("Known");
  expect(chat().compactions?.length).toBe(1);
  engine.dispose();
});

test("a second clarification leaves an editable plan based on the user's scope", async () => {
  const { engine, turns, chat, last } = await planned({ answer: () => ({ text: "Which country?" }) });
  engine.send({ text: "Portugal", research: true }, "m");
  await settle();
  expect(openPlan(chat(), last(), textOf(last()))).toEqual(["When is high tide? Portugal"]);
  expect(needsResearchAnswer(chat())).toBe(false);
  expect(turns.at(-1)?.research).toBe(undefined);
  expect(turns.length).toBe(2);
  engine.dispose();
});
