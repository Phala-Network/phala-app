import { signal } from "nsh";
import { expect, test } from "nsh/test";
import { openCode } from "./engine/markdown";
import { createPace, cutBefore, smoothText } from "./smooth-text";

/** What shows in each frame of a text that comes in pieces every 100 ms, and what had arrived by then. */
function play(pieces: readonly number[], frames = 60) {
  const pace = createPace(0);
  const seen: { now: number; shown: number; arrived: number }[] = [];
  let arrived = 0;
  let next = 0;
  for (let now = 0; now <= pieces.length * 100 + 300; now += 1000 / frames) {
    for (; next < pieces.length && now >= next * 100; next++) pace.arrive(arrived += pieces[next]!, next * 100);
    seen.push({ now, shown: pace.at(now), arrived });
  }
  return seen;
}
const steps = (seen: ReturnType<typeof play>) => seen.slice(1).map(({ shown }, index) => shown - seen[index]!.shown);

test("a text that arrives in pieces flows evenly, at any speed", () => {
  for (const size of [30, 150, 1000]) {
    const seen = play(Array(40).fill(size));
    const steady = steps(seen.filter(({ now }) => now > 1000 && now < 3900));
    const even = size / 6;
    expect(Math.min(...steady) >= Math.floor(even * 0.8) && Math.max(...steady) <= Math.ceil(even * 1.2)).toBe(true);
    // The wait stays at two pieces, however long the text gets.
    expect(Math.max(...seen.map(({ shown, arrived: all }) => all - shown)) <= size * 2).toBe(true);
    expect(seen.find(({ shown }) => shown === size * 40)!.now <= 3900 + 220).toBe(true);
  }
});

test("a late piece leaves no gap, and a slow device keeps up", () => {
  const seen = play([40, 40, 40, 40, 0, 80, 40, 40]);
  expect(Math.min(...steps(seen.filter(({ now }) => now > 50 && now < 750))) > 0).toBe(true);
  expect(play(Array(20).fill(100), 8).at(-1)!.shown).toBe(2000);
});

test("a text is cut between words, and between characters where a script has no spaces", () => {
  const cut = (text: string, at: number, from = 0) => text.slice(0, cutBefore(text, at, from));
  expect(cut("The harbour works", 8)).toBe("The ");
  expect(cut("The harbour works", 11)).toBe("The harbour");
  // More of the last word may come.
  expect(cut("The harb", 8)).toBe("The ");
  expect(cut("港口是船只停靠的地方", 3)).toBe("港口是");
  expect(cut("港口是", 3)).toBe("港口是");
  expect(cut("a".repeat(60), 40)).toBe("a".repeat(40));
  expect(cut("one two", 5, 5)).toBe("one t");
});

test("emoji, accents, marks and the numbers of sources stay whole", () => {
  for (const whole of ["👩🏽‍✈️", "🇳🇱", "👨‍👩‍👧", "é", "**", "```", "\\(", "[12]"]) {
    const text = `一${whole}一`;
    for (let at = 1; at <= whole.length; at++) expect(text.slice(0, cutBefore(text, at, 1))).toBe("一");
    expect(cutBefore(text, whole.length + 1, 1)).toBe(whole.length + 1);
  }
  // The second of two flags.
  expect(cutBefore("🇳🇱🇳🇱", 6, 0)).toBe(4);
  // The next piece may join it.
  expect(cutBefore("一👩", 3, 1)).toBe(1);
});

test("what comes after a lost stream, or to a text that was there already, shows at once", () => {
  const text = signal("One two");
  const lost = signal(false);
  const smooth = smoothText({ text, live: () => true, fresh: false, lost });
  const add = (more: string) => { text.update((all) => all + more); };
  // The chat was opened with its reply half written.
  add(" three.");
  expect(smooth.text()).toBe("One two three.");
  add(" Four five six.");
  expect(smooth.text()).toBe("One two three.");
  lost.set(true);
  lost.set(false);
  add(" Seven.");
  expect(smooth.text()).toBe("One two three. Four five six. Seven.");
});

test("code whose end is yet to come is told from the text before it", () => {
  expect(openCode("One\n\n```ts x\na\n\nb")).toEqual({ before: "One\n\n", fence: "```", language: "ts", code: "a\n\nb" });
  expect(openCode("````md\n```ts\n```\n")).toEqual({ before: "", fence: "````", language: "md", code: "```ts\n```\n" });
  expect(openCode("```")).toEqual({ before: "", fence: "```", language: "", code: "" });
  expect(openCode("~~~ a `b`\nc")).toEqual({ before: "", fence: "~~~", language: "a", code: "c" });
  for (const text of ["", "One\n", "```npm install```\n\nThen", "````a``` b\n", "```\na\n```", "- one\n  ```ts\n  a", "> ```\n> a"]) expect(openCode(text)).toBe(undefined);
});
