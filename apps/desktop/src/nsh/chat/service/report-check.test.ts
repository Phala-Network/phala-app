import { expect, test } from "nsh/test";
import { toHex, utf8 } from "./bytes";
import { reportCheck } from "./report-check";

const digestOf = async (text: string) => toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(text))));
type Asked = { id: number; question: string };

/** A worker that `answer` speaks for, and a page that can be hidden. */
function setUp(answer: (asked: Asked, nth: number) => Promise<object | "dies" | undefined>, { limit = 1000, starts = true } = {}) {
  const workers: { ended: boolean }[] = [];
  let asked = 0;
  const start = async () => {
    if (!starts) throw new Error("404");
    const worker = {
      ended: false, onmessage: undefined as ((event: { data: unknown }) => void) | undefined, onerror: undefined as (() => void) | undefined,
      postMessage(message: Asked) {
        void answer(message, asked++).then((said) => said === "dies" ? worker.onerror?.() : said && worker.onmessage?.({ data: said }));
      },
      terminate() { worker.ended = true; },
    };
    workers.push(worker);
    return worker as unknown as Worker;
  };
  const listeners = new Set<() => void>();
  const page = {
    visibilityState: "visible" as DocumentVisibilityState,
    addEventListener: (_: string, listener: () => void) => void listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => void listeners.delete(listener),
  };
  const show = (state: DocumentVisibilityState) => {
    page.visibilityState = state;
    for (const listener of [...listeners]) listener();
  };
  const { check } = reportCheck({ build: async () => "ours", start, page: page as unknown as Document, limit });
  return { check, workers, show, listeners };
}
const honest = async ({ id, question }: Asked) => {
  const { nonce, report } = JSON.parse(question);
  return { id, build: "ours", digest: await digestOf(question), transcript: { nonce, report, lines: [], verdict: { verified: true, line: "" }, verification: {} } };
};
const NOT_PROVEN = { kind: "verification" };

test("each question gets its own answer, whichever comes first, from one worker", async () => {
  const { check, workers } = setUp(async (asked, nth) => {
    await new Promise((resolve) => { setTimeout(resolve, nth ? 0 : 30); });
    return honest(asked);
  });
  const found = await Promise.all(["a", "b"].map((nonce) => check({ of: nonce }, nonce, {})));
  expect(found.map(({ nonce, report }) => [nonce, report])).toEqual([["a", { of: "a" }], ["b", { of: "b" }]]);
  expect(workers.length).toBe(1);
});

test("nothing but the answer of this build to this very question is a proof", async () => {
  for (const [name, lie] of Object.entries({
    "another build": { build: "theirs" },
    "another report": { digest: await digestOf("another") },
    "another nonce": { transcript: { nonce: "other", lines: [], verdict: { verified: true, line: "" }, verification: {} } },
    "no result": { transcript: undefined },
    "an error": { transcript: undefined, error: "broken" },
  })) {
    const { check } = setUp(async (asked) => ({ ...await honest(asked), ...lie }));
    expect([name, await check({}, "n", {}).catch(({ kind }) => ({ kind }))]).toEqual([name, NOT_PROVEN]);
  }
});

test("a worker that does not start, dies or stays silent proves nothing, and the next check has a new one", async () => {
  await expect(setUp(honest, { starts: false }).check({}, "n", {})).rejects.toMatchObject(NOT_PROVEN);
  for (const end of ["dies", undefined] as const) {
    const { check, workers } = setUp(async (asked, nth) => nth < 2 ? end : honest(asked), { limit: 30 });
    const both = await Promise.allSettled([check({}, "a", {}), check({}, "b", {})]);
    expect(both.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
    expect((await check({}, "c", {})).nonce).toBe("c");
    expect(workers.map(({ ended }) => ended)).toEqual([true, false]);
  }
});

test("what a sleeping page missed is checked once more when it is seen again", async () => {
  let works = false;
  let asked = 0;
  const { check, show, listeners } = setUp(async (question) => { asked++; return works ? honest(question) : "dies"; });
  const settled: string[] = [];
  const ask = () => check({}, "n", {}).then(() => settled.push("proven"), () => settled.push("not proven"));
  show("hidden");
  const first = ask();
  await new Promise((resolve) => { setTimeout(resolve, 30); });
  expect([asked, settled]).toEqual([1, []]);
  works = true;
  show("visible");
  await first;
  // Not again and again.
  works = false;
  show("hidden");
  const second = ask();
  show("visible");
  await second;
  expect([asked, settled, listeners.size]).toEqual([4, ["proven", "not proven"], 0]);
});
