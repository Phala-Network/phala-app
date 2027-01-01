import { expect, test } from "nsh/test";
import inventory from "../../../../../../services/chat/fixtures/inventory.json" with { type: "json" };
import { toHex } from "./bytes";
import { sha256, sumOf } from "./sum";

test("a device and the service work out the same sum", () => {
  expect(inventory.map(({ records }) => sumOf(records.map(({ id, revision }) => [id, revision])))).toEqual(inventory.map(({ sum }) => sum));
});

test("the hash is the browser's own, whatever the length", async () => {
  for (const length of [0, 1, 55, 56, 63, 64, 65, 119, 1000, 70_000]) {
    const content = crypto.getRandomValues(new Uint8Array(Math.min(length, 65_536)));
    expect([length, toHex(sha256(content))]).toEqual([length, toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", content)))]);
  }
});
