import { signal } from "nsh";
import { expect, test } from "nsh/test";
import type { AssistantMessage } from "./engine/types";
import { lockAfter, readingSpeed } from "./preferences";
import { createReadAloud, type Utterance, type Voices } from "./read-aloud";
import { utterancesOf } from "./utterances";

const say = (markdown: string, ...voices: string[]) => utterancesOf(markdown, [{ n: 1, url: "https://example.com", title: "" }], new Set(voices), "en")
  .map(({ text, language }) => `${language}: ${text}`);

test("the words that are seen are read, and what cannot be read is named", () => {
  expect(say([
    "# The **plan** [1]", "See [the docs](https://example.com/a?b=c) or https://www.example.org/x/y_z, and `npm test`.", "1. First", "2. Second\n   - inner",
    "```js\nconst secret = 1;\n```", "| a | b |\n| - | - |\n| c | d |", "$$\\frac{a}{b}$$", "With $x$ and $\\sqrt{2}$ it holds.", "---", "👍",
  ].join("\n\n"), "en")).toEqual([
    "en: The plan", "en: See the docs or example.org, and npm test.", "en: 1, First", "en: 2, Second", "en: inner",
    "en: Code, not read.", "en: A table, not read.", "en: A formula.", "en: With x and", "en: A formula.", "en: it holds.",
  ]);
});

test("each language has its own voice, and a Chinese one also says the English words within", () => {
  expect(say("在 macOS 上用 `brew install` 安装。Then restart it. 完成了。", "en", "zh")).toEqual(["zh: 在 macOS 上用 brew install 安装。", "en: Then restart it.", "zh: 完成了。"]);
  expect(say("The word 你好 means hello.", "en", "zh")).toEqual(["en: The word", "zh: 你好", "en: means hello."]);
  expect(say("The word 你好 means hello.", "en")).toEqual(["en: The word 你好 means hello."]);
  expect(say("東京は日本の首都です。人口最多。", "ja", "zh")).toEqual(["ja: 東京は日本の首都です。人口最多。"]);
});

const reply = (id: string, text: string) => ({ id, role: "assistant", status: "done", parts: [{ type: "text", text }] }) as unknown as AssistantMessage;

function device(tags: string[], away?: () => boolean) {
  const spoken: { utterances: readonly Utterance[]; signal: AbortSignal; end: () => void; fail: () => void }[] = [];
  const speeds: number[] = [];
  let change = (_tags: readonly string[]) => {};
  const voices: Voices = {
    watch(listener) { change = listener; listener(tags); return () => {}; },
    setSpeed: (speed) => { speeds.push(speed); },
    speak: (utterances, stopped) => new Promise((resolve, reject) => spoken.push({ utterances, signal: stopped, end: resolve, fail: () => reject(new Error("no sound")) })),
  };
  let failures = 0;
  return { aloud: createReadAloud(voices, () => { failures++; }, away), spoken, speeds, change: (next: string[]) => change(next), failures: () => failures };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

test("there is reading only with a voice on the device for the reply, also when the voices change", () => {
  const { aloud, change } = device([]);
  expect(aloud.available(reply("a", "Hello"))).toBe(false);
  change(["en-US"]);
  expect([aloud.available(reply("a", "Hello")), aloud.available(reply("b", "你好，世界"))]).toEqual([true, false]);
  expect(aloud.available(reply("c", "```js\nconst long = 'code in English letters';\n```\n你好"))).toBe(false);
});

test("one reply is read at a time, until its end, a second press, or until it is out of sight", async () => {
  const { aloud, spoken, failures } = device(["en-US"]);
  const shown = signal(true);
  const start = (id: string) => aloud.start(reply(id, "Hello"), () => shown());
  start("a");
  start("b");
  expect([spoken[0]!.signal.aborted, aloud.isReading("a"), aloud.isReading("b")]).toEqual([true, false, true]);
  // The first one tells its end late.
  spoken[0]!.end();
  await settle();
  expect(aloud.isReading("b")).toBe(true);
  spoken[1]!.end();
  await settle();
  expect(aloud.isReading("b")).toBe(false);
  start("a");
  shown.set(false);
  await settle();
  expect([spoken[2]!.signal.aborted, aloud.isReading("a")]).toEqual([true, false]);
  shown.set(true);
  start("a");
  spoken[3]!.fail();
  await settle();
  expect([aloud.isReading("a"), failures()]).toEqual([false, 1]);
});

test("a change of speed reaches the voices while they read, and does not begin the reply again", async () => {
  const { aloud, spoken, speeds } = device(["en-US"]);
  aloud.start(reply("a", "Hello"), () => true);
  readingSpeed.set("1.5");
  await settle();
  expect([speeds, spoken.length, aloud.isReading("a")]).toEqual([[1, 1.5], 1, true]);
  readingSpeed.set("1");
});

for (const [lock, goesOn] of [["off", true], ["60", false]] as const) {
  test(`with the app's lock ${lock === "off" ? "off, reading goes on" : "on, reading stops at once"} when the phone is locked`, async () => {
    lockAfter.set(lock);
    const away = signal(false);
    const { aloud, spoken } = device(["en-US"], away);
    aloud.start(reply("a", "Hello"), () => true);
    await settle();
    expect(aloud.isReading("a")).toBe(true);
    away.set(true);
    await settle();
    expect([aloud.isReading("a"), spoken[0]!.signal.aborted]).toEqual([goesOn, !goesOn]);
    lockAfter.set("off");
  });
}
