import { signal } from "nsh";
import { expect, test } from "nsh/test";
import { createPace, cutBefore, smoothText } from "./smooth-text";

test("a reply that goes on keeps its last word until more of it comes", async () => {
  // No page draws frames here. So this is the first test: the others leave one waiting.
  const { requestAnimationFrame } = globalThis;
  Object.assign(globalThis, { requestAnimationFrame: (draw: () => void) => setTimeout(draw, 5) });
  const live = signal(false);
  const smooth = smoothText({ text: signal("The passcode is violet"), live, fresh: false, lost: () => false });
  live.set(true);
  for (let time = 0; time < 8; time++) {
    expect(smooth.text()).toBe("The passcode is violet");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  Object.assign(globalThis, { requestAnimationFrame });
});

/** What shows in each frame of a text that comes in pieces every 100 ms, and what had arrived by then. */
function play(pieces: readonly number[], frames = 60) {
  const pace = createPace(0);
  const seen: { now: number; shown: number; arrived: number }[] = [];
  let arrived = 0;
  let next = 0;
  for (let now = 0; now <= pieces.length * 100 + 900; now += 1000 / frames) {
    for (; next < pieces.length && now >= next * 100; next++) if (pieces[next]) pace.arrive(arrived += pieces[next]!, next * 100);
    seen.push({ now, shown: pace.move(now), arrived });
  }
  return seen;
}
const steps = (seen: ReturnType<typeof play>) => seen.slice(1).map(({ shown }, index) => shown - seen[index]!.shown);

test("a text that arrives in pieces flows evenly, at any speed", () => {
  for (const size of [30, 150, 1000]) {
    const seen = play(Array(60).fill(size));
    const steady = steps(seen.filter(({ now }) => now > 4000 && now < 5900));
    const even = size / 6;
    expect(Math.min(...steady) >= Math.floor(even * 0.8) && Math.max(...steady) <= Math.ceil(even * 1.2)).toBe(true);
    // The first letters come at once, and the wait does not grow with the text.
    expect(seen.find(({ shown }) => shown > 0)!.now < 50).toBe(true);
    expect(Math.max(...seen.map(({ shown, arrived: all }) => all - shown)) <= size * 4.5).toBe(true);
    expect(Math.max(...seen.filter(({ now }) => now > 4000).map(({ shown, arrived: all }) => all - shown)) <= size * 2.5).toBe(true);
  }
});

test("a text in bursts fills the pauses between them, and a slow device keeps up", () => {
  const seen = play(Array.from({ length: 80 }, (_, index) => index % 5 ? 0 : 130));
  const later = steps(seen.filter(({ now }) => now > 1000 && now < 7500));
  expect(Math.min(...later) > 0 && Math.max(...later) < 10).toBe(true);
  expect(play(Array(20).fill(100), 8).at(-1)!.shown).toBe(2000);
});

test("neither the size of a piece nor a late one shows in the speed", () => {
  // As many letters in each second, in pieces of very different sizes.
  const seen = play(Array.from({ length: 60 }, (_, index) => [20, 160, 60, 120][index % 4]!));
  const later = steps(seen.filter(({ now }) => now > 2000 && now < 5900));
  expect(Math.min(...later) >= 11 && Math.max(...later) <= 19).toBe(true);
});

test("once all is written the rest runs out quickly", () => {
  const pace = createPace(0);
  pace.arrive(600, 0);
  pace.move(16);
  pace.finish();
  let now = 16;
  let largest = 0;
  for (let before = pace.move(now); !pace.done(); before = pace.move(now)) {
    now += 16;
    largest = Math.max(largest, pace.move(now) - before);
  }
  expect(now <= 300 && largest < 60).toBe(true);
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

test("stopped or broken off, nothing of a text is held back", () => {
  const live = signal(true);
  const text = signal("");
  const smooth = smoothText({ text, live, fresh: true, lost: () => false });
  text.set("One two three four five six seven.");
  expect(smooth.text()).toBe("");
  live.set(false);
  expect(smooth.text()).toBe("One two three four five six seven.");
  expect(smooth.flowing()).toBe(false);
});

test("what was there at once does not come in softly", () => {
  const live = signal(true);
  const lost = signal(false);
  const text = signal("One two");
  const smooth = smoothText({ text, live, fresh: false, lost });
  expect(smooth.soft()).toBe(false);
  text.update((all) => `${all} three`);
  text.update((all) => `${all} four five.`);
  expect(smooth.soft()).toBe(true);
  // A stream that was lost comes back with more.
  lost.set(true);
  text.update((all) => `${all} Six.`);
  lost.set(false);
  text.update((all) => `${all} Seven.`);
  expect(smooth.text()).toBe("One two three four five. Six. Seven.");
  expect(smooth.soft()).toBe(false);
  text.update((all) => `${all} Eight nine ten.`);
  expect(smooth.soft()).toBe(true);
  live.set(false);
  expect(smooth.text()).toBe("One two three four five. Six. Seven. Eight nine ten.");
  expect(smooth.soft()).toBe(false);
});
