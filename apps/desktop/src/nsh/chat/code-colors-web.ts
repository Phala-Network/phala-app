// The colors of code in a browser, found in a worker (chat-web/color-thread.ts). NSH
// finds them between two frames, where the first TypeScript holds the page for a
// second. The worker has the same parser and rules. Code is untrusted: what is too
// long or takes too long stays plain, as all does where no worker can start.
import { host } from "nsh";
import type { CodeColors, Pieces } from "./code-colors";
import { coloredAs } from "./code-language";
import thread from "./service/web/colors.js?url";
import program from "./service/web/colors.wasm?url";
import rules from "./service/web/syntaxes.bin?url";
// To ship it with them.
import "./service/web/colors-licenses.txt?url";

const LONGEST = 30_000;
// In seconds. A quarter of a processor core needs 3 for its slowest line, the first
// of TypeScript, and 27 for a hundred blocks of real code; two cores need 0.6 and 6.
/** For the worker and what it loads. */
const START_LIMIT = 60;
/** Without a line done. */
const STILL_LIMIT = 8;
/** For all code of the page together. While it is used up, code stays plain. */
export const BUSY_LIMIT = 60;
/** Given back in a minute, for a page that stays open all day. */
const REFILL = 2;
/** After so many pieces that were stopped, those that NSH may not color either stay plain. */
const STOPS = 2;
const KEPT = 200;

/** Of the worker, with its time in milliseconds. Without a value it is no use any more. */
export interface Answer { value?: Pieces; time: number }

const found = new Map<string, Pieces | undefined>();
let worker: Promise<Worker> | undefined;
let stopped = 0;
/** One piece of code after the other, so that each has its own time. */
let last: Promise<unknown> = Promise.resolve();

const address = async (asset: string) => String(await host.call("asset.url", asset));

/** The seconds of work done, of which some are given back with the time. */
export function createBusy(now = performance.now()) {
  let busy = 0;
  return {
    at(time = performance.now()) {
      busy = Math.max(0, busy - (time - now) / 60_000 * REFILL);
      now = time;
      return busy;
    },
    add(seconds: number) { busy += seconds; },
  };
}
const busy = createBusy();

/**
 * What the worker finds, and the seconds it took. It is given up after `limit`
 * seconds without a sign of progress, or `left` in all. They are counted one by one,
 * so that the time a phone sleeps is not among them.
 */
function ask(running: Worker, message: object, limit: number, left: number): Promise<{ value?: Pieces; seconds: number }> {
  return new Promise((resolve) => {
    let seconds = 0, still = 0;
    const end = (value?: Pieces, time = seconds) => {
      clearInterval(timer);
      resolve({ value, seconds: Math.min(time, seconds + 1) });
    };
    const timer = setInterval(() => {
      seconds++;
      if (++still >= limit || seconds >= left) end();
    }, 1_000);
    running.onerror = () => end();
    running.onmessage = ({ data }: MessageEvent<Answer | null>) => {
      still = 0;
      if (data) end(data.value, data.time / 1_000);
    };
    running.postMessage(message);
  });
}

async function start(): Promise<Worker> {
  const [script, ...addresses] = await Promise.all([thread, program, rules].map(address));
  const running = new Worker(script!, { type: "module" });
  const { value, seconds } = await ask(running, { program: addresses[0], rules: addresses[1] }, START_LIMIT, START_LIMIT);
  // The first one may wait for a slow connection. Those after a stop find all in the browser's cache.
  if (stopped) busy.add(seconds);
  if (value) return running;
  running.terminate();
  throw new Error("No colors for code");
}

async function find(language: string, code: string): Promise<Pieces | undefined> {
  if (code.length > LONGEST || (stopped >= STOPS && !coloredAs(language, code))) return undefined;
  const running = await (worker ??= start());
  const { value, seconds } = await ask(running, { language, code }, STILL_LIMIT, Math.max(STILL_LIMIT, BUSY_LIMIT - busy.at()));
  busy.add(seconds);
  if (!value) {
    running.terminate();
    worker = undefined;
    stopped++;
  }
  return value;
}

const keyOf = (language: string, code: string) => `${language}\n${code}`;

export const workerColors: CodeColors = {
  known: (language, code) => found.get(keyOf(language, code)),
  find(language, code) {
    const key = keyOf(language, code);
    const next = last.then(async () => {
      if (found.has(key)) return found.get(key);
      // Not kept, so that it is tried again when it comes into view later.
      if (busy.at() >= BUSY_LIMIT) return undefined;
      const pieces = await find(language, code);
      if (found.size >= KEPT) found.delete(found.keys().next().value!);
      found.set(key, pieces);
      return pieces;
    }).catch(() => {
      // It could not start, maybe for want of a connection. The next piece of code tries again.
      worker = undefined;
      return undefined;
    });
    last = next;
    return next;
  },
};
