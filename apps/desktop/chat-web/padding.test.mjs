// The sizes of sealed requests are those the service uses. After build.mjs:
// node --test chat-web/padding.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { paddedLength } from "../.nsh/verifier/src/ohttp/padding.ts";
import sizes from "../../../services/chat/fixtures/sizes.json" with { type: "json" };

test("a request gets the size that the service expects", () => {
  for (const { length, padded } of sizes) assert.equal(paddedLength(length), padded, String(length));
});
