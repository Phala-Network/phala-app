import { expect, test } from "nsh/test";
import { BUSY_LIMIT, createBusy } from "./code-colors-time";

test("time spent on colors comes back slowly, and no more than was spent", () => {
  const MINUTE = 60_000;
  const busy = createBusy(0);
  busy.add(BUSY_LIMIT);
  expect(busy.at(0)).toBe(BUSY_LIMIT);
  expect(busy.at(MINUTE)).toBe(BUSY_LIMIT - 2);
  busy.add(10);
  expect(busy.at(2 * MINUTE)).toBe(BUSY_LIMIT + 6);
  // A day later all of it is there again, and not more.
  expect(busy.at(24 * 60 * MINUTE)).toBe(0);
  busy.add(BUSY_LIMIT);
  expect(busy.at(24 * 60 * MINUTE)).toBe(BUSY_LIMIT);
});
