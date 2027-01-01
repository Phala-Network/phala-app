// What the built worker says about the hardware when the vendor's certificates are
// missing, and when they are wrong, and that it proves nothing without its program. After build.mjs: node --test chat-web/report.test.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { afterEach, mock, test } from "node:test";
import recorded from "../.nsh/verifier/test/fixtures/gateway_attestation.json" with { type: "json" };

/** The certificates as the vendor gave them out, by path. */
const kept = new Map(recorded.pccs_responses.map(({ url, status, headers, body_base64 }) => {
  const { pathname, search } = new URL(url);
  return [pathname + search, () => new Response(Buffer.from(body_base64, "base64"), { status, headers })];
}));
const program = await readFile(new URL("../src/nsh/chat/service/web/hardware.wasm", import.meta.url));
const answers = [];
globalThis.postMessage = (answer) => answers.push(answer);
/** What the page would hear of as the worker's failure, on which it gives it up. */
const failures = [];
let failed;
globalThis.addEventListener = (_, listener) => { failed = listener; };
globalThis.reportError = (error) => { failures.push(error); failed(); };
let started = 0;
/** A worker of its own. */
async function start(message) {
  globalThis.onmessage = null;
  await import(`../src/nsh/chat/service/web/report.js?${++started}`);
  const heard = globalThis.onmessage;
  if (message) await heard({ data: message });
  return async (report) => {
    await heard({ data: { id: 1, question: JSON.stringify({ report, nonce: recorded.nonce, options: { now: Date.parse(recorded.captured_at) / 1000 } }) } });
    return answers.pop();
  };
}
const worker = await start({ program });
const ask = async (report = recorded.report) => {
  const { transcript } = await worker(report);
  return { hardware: transcript.lines.find(({ id }) => id === "id-1").status, unchecked: Boolean(transcript.hardwareUnchecked), dated: transcript.hardwareDated === true, verified: transcript.verdict.verified };
};
const OPEN = { hardware: "fail", unchecked: true, dated: false, verified: false };
const REFUTED = { hardware: "fail", unchecked: false, dated: false, verified: false };
afterEach(() => { mock.restoreAll(); failures.length = 0; });
/** Answers as the vendor did. */
const asRecorded = async (address, { signal }) => {
  signal.throwIfAborted();
  const { pathname, search } = new URL(address);
  return kept.get(pathname + search.replace("&update=standard", ""))();
};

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
  const fetched = mock.method(globalThis, "fetch", async (address, init) => {
    const answer = await asRecorded(address, init);
    if (!new URL(address).pathname.endsWith("/tcb")) return answer;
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

test("without its program, or after it broke, nothing is proven and the worker is given up", async () => {
  mock.method(globalThis, "fetch", asRecorded);
  const unproven = async (ask) => {
    const { transcript, error } = await ask(recorded.report);
    assert.equal(transcript, undefined);
    assert.ok(error);
  };
  await unproven(await start());
  await unproven(await start({ program: new Uint8Array([1, 2, 3]) }));
  assert.equal(failures.length, 1);

  const made = WebAssembly.instantiate;
  mock.method(WebAssembly, "instantiate", async (...given) => {
    const { instance, module } = await made(...given);
    const verify = () => { throw new WebAssembly.RuntimeError("unreachable"); };
    return { module, instance: { exports: { ...instance.exports, verify, verifyTo: verify } } };
  });
  failures.length = 0;
  const crashed = await start({ program });
  await unproven(crashed);
  assert.ok(failures[0] instanceof WebAssembly.RuntimeError);
  failures.length = 0;
  // Nor with the next question.
  await unproven(crashed);
  assert.equal(failures.length, 0);
});
