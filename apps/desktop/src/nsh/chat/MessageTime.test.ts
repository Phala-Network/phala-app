import { expect, test } from "nsh/test";
import { messageTime } from "./MessageTime";

test("a message shows its time, and none that is guessed or no time", () => {
  expect(messageTime({ createdAt: Date.UTC(2026, 4, 3, 12) })).toContain("2026");
  for (const message of [{ createdAt: 5, undated: true as const }, { createdAt: NaN }, { createdAt: 1e300 }]) expect(messageTime(message)).toBe(undefined);
});
