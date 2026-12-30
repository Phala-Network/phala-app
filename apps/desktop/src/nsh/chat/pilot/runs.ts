// The preview's stand-in for the chat service: runs that go on by the clock,
// with the page open or not. It opens no connection and proves nothing.
import { type KeyValues, memoryValues } from "../engine/storage";
import { attachmentsOf, textOf } from "../engine/tree";
import { ChatError, type ChatModel, type ChatTransport, type ReasoningPart, type ReplyEvent, type RunEvent, type TextPart, type Turn, type Usage } from "../engine/types";
import type { DemoState } from "./mock";
import { sampleFor } from "./samples";

export interface SampleServiceOptions {
  state: () => DemoState;
  models: () => readonly ChatModel[];
  /** Holds the runs, so every tab and the next visit find them. */
  storage: KeyValues;
  /** The pause between two chunks, in milliseconds. */
  pace?: number;
  now?: () => number;
}

/** A recorded reply and when it began. What the user wrote is not part of it. */
interface SampleRun {
  startedAt: number;
  pace: number;
  title?: string;
  reasoning: string;
  text: string;
  cut?: "length";
  verified: boolean;
  usage: Usage;
}

/** An event and when it happens, in milliseconds since the run started. */
type TimedEvent = RunEvent & { at: number };

const RUN = "demo.run.";
/** Kept apart from the run, so a stop from another tab, or before the start, always counts. */
const STOP = "demo.stop.";
const KEEP = 24 * 60 * 60 * 1000;
/** How long "Connection lost" lasts. */
const OUTAGE = 4000;

export function sampleService(options: SampleServiceOptions): ChatTransport {
  const { state, storage } = options;
  const pace = options.pace ?? 24;
  const now = options.now ?? Date.now;
  const temporary = memoryValues();
  const memoryRuns = new Set<string>();
  const place = (id: string) => memoryRuns.has(id) ? temporary : storage;
  /** When the stream of a run was cut, for "Connection lost". */
  const outages = new Map<string, number>();
  void expire(storage, now());

  return {
    async verify(signal) {
      await wait(pace * 30, signal);
      while (state() === "checking") await wait(200, signal);
      if (state() === "checkFailed") throw new ChatError("verification", "Sample failure: the hardware's signature does not match.");
      if (state() === "unreachable") throw new ChatError("network", "The service did not answer.");
    },

    listModels: async () => [...options.models()],

    async start(turn, signal) {
      if (turn.temporary) memoryRuns.add(turn.id);
      if (await place(turn.id).getItem(RUN + turn.id)) return;
      if (state() === "offline") throw new ChatError("network", "You are offline.");
      await wait(pace * 10, signal);
      if (state() === "outOfCredit") throw new ChatError("quota", "Your credit is used up.");
      if (state() === "tooLong") throw new ChatError("contextTooLong", "This chat is too long for the model. Start a new chat, or choose a model that reads more.");
      if (state() === "modelGone") throw new ChatError("modelUnavailable", "This model is not available. Choose another model.");
      await place(turn.id).setItem(RUN + turn.id, JSON.stringify(record(turn, state(), pace, now())));
    },

    async *follow(id, after, signal) {
      const saved = await place(id).getItem(RUN + id);
      if (!saved) throw new ChatError("runNotFound", "This reply is not kept any more.");
      const run: SampleRun = JSON.parse(saved);
      const events = timeline(run);
      for (let cursor = after; ;) {
        if (state() === "offline" || now() < (outages.get(id) ?? 0) + OUTAGE) throw new ChatError("network", "The service did not answer.");
        const stopped = Number(await place(id).getItem(STOP + id) ?? Infinity) - run.startedAt;
        for (const item of until(events, stopped)) {
          if (item.cursor <= cursor) continue;
          if (item.at > now() - run.startedAt) break;
          const past = cursor === after ? snapshot(until(events, stopped), now() - run.startedAt, after) : undefined;
          yield past ?? { cursor: item.cursor, event: item.event };
          cursor = past?.cursor ?? item.cursor;
          if (past) break;
          if (state() === "lost" && !outages.has(id) && cursor > 60) {
            outages.set(id, now());
            throw new ChatError("interrupted", "The connection was lost.");
          }
        }
        if (cursor >= until(events, stopped).at(-1)!.cursor) return;
        await wait(pace, signal);
      }
    },

    async cancel(id) {
      if (state() === "offline") throw new ChatError("network", "You are offline.");
      if (!await place(id).getItem(STOP + id)) await place(id).setItem(STOP + id, String(now()));
    },
  };
}

function record(turn: Turn, state: DemoState, pace: number, startedAt: number): SampleRun {
  const asked = turn.messages.findLast(({ role }) => role === "user")!;
  const sample = sampleFor(textOf(asked), attachmentsOf(asked).map(({ name }) => name));
  const cut = state === "cutOff" && !turn.resume ? "length" : undefined;
  return {
    startedAt, pace, cut, verified: state !== "unverified",
    usage: { input: state === "nearlyFull" ? 250_000 : 400, output: 200 },
    title: turn.title ? sample.title : undefined,
    reasoning: turn.resume ? "" : sample.reasoning ?? "",
    text: sample.text.slice(turn.resume ? textOf(turn.messages.at(-1)!).length : 0, cut ? Math.min(420, sample.text.length - 40) : undefined),
  };
}

/** Everything a run ever says and when: the same on each visit. */
function timeline({ pace, title, reasoning, text, cut, verified, usage }: SampleRun): TimedEvent[] {
  const events: TimedEvent[] = [];
  let at = 0;
  const add = (event: ReplyEvent, steps: number) => {
    at += steps * pace;
    events.push({ cursor: events.length + 1, at, event });
  };
  at += pace * 10;
  for (const piece of chunks(reasoning)) add({ type: "reasoning", text: piece }, 1);
  for (const piece of chunks(text)) add({ type: "text", text: piece }, 1);
  add({ type: "finish", cut }, 0);
  add({ type: "usage", usage }, 0);
  if (title) add({ type: "title", title }, 10);
  add({ type: "verification", verification: verified ? { state: "verified" }
    : { state: "failed", detail: "Sample failure: the signed receipt does not match this reply." } }, 10);
  add({ type: "end", state: "done" }, 0);
  return events;
}

/** What is left of the events when the run is stopped at this time. After the reply's end it changes nothing. */
function until(events: readonly TimedEvent[], stopped: number): readonly TimedEvent[] {
  const end = events.findIndex(({ at }) => at > stopped);
  if (end < 0 || events.slice(0, end).some(({ event }) => event.type === "finish")) return events;
  // Another tab may have read a little past the stop, so the end comes after every other cursor.
  return [...events.slice(0, end), { cursor: events.length + 1, at: Math.max(0, stopped), event: { type: "end", state: "stopped" } }];
}

/** The text written by now as one event, for someone who comes back. */
function snapshot(events: readonly TimedEvent[], elapsed: number, after: number): RunEvent | undefined {
  const parts: (TextPart | ReasoningPart)[] = [];
  let cursor = 0;
  let before = 0;
  for (const { at, cursor: next, event } of events) {
    if (at > elapsed || (event.type !== "text" && event.type !== "reasoning")) break;
    const last = parts.at(-1);
    if (last?.type === event.type) last.text += event.text;
    else parts.push(event.type === "text" ? { type: "text", text: event.text } : { type: "reasoning", text: event.text, ms: 0 });
    const part = parts.at(-1)!;
    if (part.type === "reasoning") part.ms += at - before;
    before = at;
    cursor = next;
  }
  return cursor > after + 1 ? { cursor, event: { type: "snapshot", parts } } : undefined;
}

async function expire(storage: KeyValues, now: number) {
  for (const key of await storage.keys()) {
    const value = key.startsWith(RUN) || key.startsWith(STOP) ? await storage.getItem(key) : null;
    if (value && now - (key.startsWith(RUN) ? JSON.parse(value).startedAt : Number(value)) > KEEP) await storage.removeItem(key);
  }
}

/** About one token each: a few letters, or one or two Chinese characters. */
function chunks(text: string): string[] {
  return text.match(/\s*[\u3000-\u9fff\uff00-\uffef]{1,2}|\s*[^\s\u3000-\u9fff\uff00-\uffef]{1,5}|\s+/g) ?? [];
}

export function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}
