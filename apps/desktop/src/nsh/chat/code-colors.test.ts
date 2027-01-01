import { expect, test } from "nsh/test";
import { setCodeColors, warmColors } from "./code-colors";

test("the rules of a language are got ahead with the first line of code, once it is whole", () => {
  const asked: string[] = [];
  setCodeColors({ known: () => undefined, find: async (language, code) => { asked.push(`${language} ${code}`); return undefined; } });
  expect(warmColors("ts", "\n  const a")).toBe(false);
  expect(warmColors("ts", "\n  const a = 1;\nlet")).toBe(true);
  expect(asked).toEqual(["ts const a = 1;"]);
  // A line that does not end, such as of a picture, is looked at in each frame.
  const line = "x".repeat(200_000);
  const from = performance.now();
  for (let time = 0; time < 50; time++) warmColors("ts", line);
  expect(performance.now() - from < 500).toBe(true);
});
