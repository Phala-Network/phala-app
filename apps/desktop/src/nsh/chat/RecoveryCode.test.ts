import { expect, test } from "nsh/test";
import { isDue } from "./RecoveryCode";

test("the code is offered after the first answer, and once more when the chats are a week old, also to somebody who only reads", () => {
  const chats = { id: "a", createdOn: "2026-12-01" };
  const day = (number: number) => Date.parse("2026-12-01") + number * 86_400_000;
  expect(isDue(null, chats, day(0), false)).toBe(false);
  expect(isDue(null, chats, day(0), true)).toBe(true);
  expect(isDue(null, chats, day(8), false)).toBe(true);
  expect(isDue(`a ${day(0)}`, chats, day(6), true)).toBe(false);
  expect(isDue(`a ${day(0)}`, chats, day(8), false)).toBe(true);
  expect(isDue(`a ${day(8)}`, chats, day(30), true)).toBe(false);
  // Other chats, on the same device.
  expect(isDue(`b ${day(8)}`, chats, day(1), false)).toBe(false);
  expect(isDue(`b ${day(8)}`, chats, day(1), true)).toBe(true);
});
