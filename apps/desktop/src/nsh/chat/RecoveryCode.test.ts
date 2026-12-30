import { expect, test } from "nsh/test";
import { isDue } from "./RecoveryCode";

test("the code is offered at once, and once more after the first week", () => {
  const chats = { id: "a", createdOn: "2026-12-01" };
  const day = (number: number) => Date.parse("2026-12-01") + number * 86_400_000;
  expect(isDue(null, chats, day(0))).toBe(true);
  expect(isDue(`a ${day(0)}`, chats, day(6))).toBe(false);
  expect(isDue(`a ${day(0)}`, chats, day(8))).toBe(true);
  expect(isDue(`a ${day(8)}`, chats, day(30))).toBe(false);
  // Other chats, on the same device.
  expect(isDue(`b ${day(8)}`, chats, day(8))).toBe(true);
});
