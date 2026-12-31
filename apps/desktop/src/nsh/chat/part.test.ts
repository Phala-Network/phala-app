import { expect, test } from "nsh/test";
import { part } from "./part";

test("a part that did not load is loaded again the next time, and then kept", async () => {
  let loads = 0;
  const load = part(async () => { if (++loads === 1) throw new TypeError("Failed to fetch"); return loads; });
  const failed = await Promise.allSettled([load(), load()]);
  expect(failed.map((one) => one.status === "rejected" && one.reason.kind)).toEqual(["unloaded", "unloaded"]);
  expect([await load(), await load(), loads]).toEqual([2, 2, 2]);
});
