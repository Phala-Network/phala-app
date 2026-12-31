// What the built worker says about the hardware when the vendor's certificates are
// missing, and when they are wrong. After build.mjs: node --test chat-web/report.test.mjs
import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";
import recorded from "../.nsh/verifier/test/fixtures/gateway_attestation.json" with { type: "json" };

/** The certificates as the vendor gave them out, by path. */
const kept = new Map(recorded.pccs_responses.map(({ url, status, headers, body_base64 }) => {
  const { pathname, search } = new URL(url);
  return [pathname + search, () => new Response(Buffer.from(body_base64, "base64"), { status, headers })];
}));
const answers = [];
globalThis.postMessage = (answer) => answers.push(answer);
globalThis.onmessage = null;
await import("../src/nsh/chat/service/web/report.js");
const ask = async (report = recorded.report) => {
  await onmessage({ data: { id: 1, question: JSON.stringify({ report, nonce: recorded.nonce, options: { now: Date.parse(recorded.captured_at) / 1000 } }) } });
  const { transcript } = answers.pop();
  return { hardware: transcript.lines.find(({ id }) => id === "id-1").status, unchecked: Boolean(transcript.hardwareUnchecked), dated: transcript.hardwareDated === true, verified: transcript.verdict.verified };
};
const OPEN = { hardware: "fail", unchecked: true, dated: false, verified: false };
const REFUTED = { hardware: "fail", unchecked: false, dated: false, verified: false };
afterEach(() => mock.restoreAll());

test("missing certificates leave the hardware open, and pass nothing", async () => {
  mock.method(globalThis, "fetch", async (_, { signal }) => { signal.throwIfAborted(); throw new TypeError("Failed to fetch"); });
  assert.deepEqual(await ask(), OPEN);
  for (const status of [404, 502]) {
    mock.method(globalThis, "fetch", async (_, { signal }) => { signal.throwIfAborted(); return new Response("", { status }); });
    assert.deepEqual(await ask(), OPEN);
  }
  // The page of a hotel's network, in place of all of them.
  mock.method(globalThis, "fetch", async (_, { signal }) => { signal.throwIfAborted(); return new Response("<html>Welcome</html>"); });
  assert.deepEqual(await ask(), OPEN);
  mock.method(AbortSignal, "timeout", () => AbortSignal.abort(new DOMException("late", "TimeoutError")));
  assert.deepEqual(await ask(), OPEN);
});

test("certificates that do not fit, and a quote that is wrong in itself, refute it", async () => {
  mock.method(Date, "now", () => Date.parse(recorded.captured_at));
  const fetched = mock.method(globalThis, "fetch", async (address, { signal }) => {
    signal.throwIfAborted();
    const { pathname, search } = new URL(address);
    const answer = kept.get(pathname + search)();
    if (!pathname.endsWith("/tcb")) return answer;
    // Signed for something else.
    return new Response((await answer.text()).replace(/"tcbEvaluationDataNumber":\s*\d+/, '"tcbEvaluationDataNumber":1'), answer);
  });
  assert.deepEqual(await ask(), REFUTED);
  assert.ok(fetched.mock.callCount() > 1);
  fetched.mock.resetCalls();
  const report = structuredClone(recorded.report);
  report.attestation.evidence.quote = report.attestation.evidence.quote.slice(0, 400);
  assert.deepEqual(await ask(report), REFUTED);
  assert.equal(fetched.mock.callCount(), 0);
});
