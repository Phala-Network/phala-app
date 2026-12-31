import { signal } from "nsh";
import { expect, test } from "nsh/test";
import { memoryValues } from "./engine/storage";
import type { AssistantMessage, ChatModel, Conversation } from "./engine/types";
import { chatModels, reasoningOf } from "./engine/wire";
import { createThinking, startThinking, thinkingLevels } from "./thinking";

const model = (reasoning?: unknown) => chatModels({ data: [{ id: "m", reasoning }] })[0]!;
const names = (reasoning?: unknown) => thinkingLevels(model(reasoning)).map(({ value, name }) => `${value}=${name.replace("thinking.", "")}`);

test("every level the catalog lists has a word of its own, the shortest first", () => {
  expect(names({ mandatory: false, supported_efforts: ["max", "high", "low", "none"], default_effort: "high" })).toEqual(["none=off", "low=quick", "high=standard", "max=longest"]);
  expect(names({ mandatory: true, supported_efforts: ["high", "medium", "low"], default_effort: "medium" })).toEqual(["low=quick", "medium=standard", "high=deep"]);
  expect(names({ mandatory: false, supported_efforts: ["xhigh", "high", "medium", "low"], default_effort: "low" })).toEqual(["low=quick", "medium=standard", "high=deep", "xhigh=longest"]);
});

test("a model whose default is not known can go back to it, and one that must think has no off", () => {
  expect(names({ mandatory: true, supported_efforts: ["max", "high", "low", "none"] })).toEqual(["=auto", "low=quick", "high=standard", "max=longest"]);
});

test("without a list there is on and off if thinking is optional, else nothing to choose", () => {
  expect(names({ mandatory: false, default_enabled: true })).toEqual(["off=off", "on=on"]);
  expect(model({ mandatory: false, default_enabled: false }).thinking?.usual).toBe("off");
  expect([names({ mandatory: true }), names({ mandatory: true, supported_efforts: ["high"], default_effort: "high" }), names(null), names()]).toEqual([[], [], [], []]);
});

test("a level goes out as the gateway takes it", () => {
  expect(["none", "max", "on", "off"].map(reasoningOf)).toEqual([{ effort: "none" }, { effort: "max" }, { enabled: true }, { enabled: false }]);
});

const optional = { mandatory: false, supported_efforts: ["high", "low", "none"], default_effort: "high" };
const chat = (more: Partial<Conversation> = {}): Conversation => ({ id: "c", title: "", createdAt: 0, updatedAt: 0, messages: [], chosen: {}, ...more });
const answered = chat({ messages: [{ role: "assistant", model: "m" } as AssistantMessage] });

test("a new chat takes the last choice, a chat the model answered in keeps its own or the default", async () => {
  const device = memoryValues();
  const options = { models: () => [model(optional)], offered: () => true, ask: async () => {}, device };
  createThinking(options).note("m", "none");
  const thinking = createThinking(options);
  await new Promise((resolve) => setTimeout(resolve));
  expect(thinking.of(chat(), "m")?.chosen).toBe("none");
  expect([thinking.of(answered, "m")?.chosen, thinking.wanted(answered, "m")]).toEqual([undefined, ""]);
  expect(thinking.wanted({ ...answered, thinking: { m: "low" } }, "m")).toBe("low");
});

test("a choice that cannot be checked is asked about again, and one the catalog lacks for a while stays wanted", async () => {
  const models = signal<readonly ChatModel[]>([model(optional)]);
  const offered = signal<boolean | undefined>(undefined);
  let answer: boolean | undefined;
  let asked = 0;
  const thinking = createThinking({ models, offered, ask: async () => { asked++; offered.set(answer); }, device: memoryValues() });
  const off = chat({ thinking: { m: "none" } });
  expect([thinking.of(off, "m"), thinking.wanted(off, "m")]).toEqual([undefined, "none"]);
  expect(await thinking.canHave("m", "none")).toBe(false);
  answer = true;
  expect(await thinking.canHave("m", "none")).toBe(true);
  expect(await thinking.canHave("m", "none")).toBe(true);
  expect([asked, thinking.of(off, "m")?.chosen]).toEqual([2, "none"]);

  models.set([model()]);
  expect([await thinking.canHave("m", "none"), thinking.wanted(off, "m")]).toEqual([false, "none"]);
  offered.set(false);
  expect(thinking.wanted(off, "m")).toBe(undefined);
});

test("a reply without the chosen level says so once it has started, unless it was stopped before", async () => {
  const told = async (level: string | undefined, can: boolean, withoutThinking = false, stopped = false) => {
    let times = 0;
    const abort = new AbortController();
    const start = startThinking(async () => ({ startedAt: 0, created: true, withoutThinking }), async () => { if (stopped) abort.abort(); return can; }, () => { times++; });
    await start({ id: "r", model: "m", messages: [], thinking: level }, abort.signal);
    return times;
  };
  expect([await told("none", true), await told(undefined, false)]).toEqual([0, 0]);
  expect([await told("none", false), await told("none", true, true)]).toEqual([1, 1]);
  expect(await told("none", false, false, true)).toBe(0);
});
