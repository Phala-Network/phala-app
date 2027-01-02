// The preview's stand-in for the chat service: runs that go on by the clock,
// with the page open or not. It opens no connection and proves nothing.
import { storeStart } from "../engine/fake-service";
import { isMemoryAsk } from "../engine/memory";
import { isRewriteAsk } from "../package/documents";
import { applyEvent } from "../engine/reply";
import { type ChatStorage, type KeyValues, memoryValues, RevisionConflict } from "../engine/storage";
import { decode, decodeMessage, encode, encodeMessage, type StoredComputer } from "../engine/stored";
import { attachmentsOf, textOf } from "../engine/tree";
import { type AssistantMessage, type ChannelCheckId, ChatError, type ChatModel, type ChatTransport, type FolderResult, type MessagePart, type ReplyEvent, type RunEvent, type Source, type Turn, type Usage } from "../engine/types";
import type { DemoState } from "./mock";
import { computerSamples, creationSamples, folderSample, pageSample, planSample, researchSample, sampleFor, samples, searchSample } from "./samples";
import { t } from "../i18n";

interface SampleServiceOptions {
  state: () => DemoState;
  models: () => readonly ChatModel[];
  /** Holds the runs, so every tab and the next visit find them. */
  storage: KeyValues;
  /** Where the replies are stored. */
  chats: ChatStorage;
  /** False: the service has no computers. */
  computer?: boolean;
  /** What the service does with folders. */
  folder?: readonly string[];
}

/** A recorded reply and when it began. What the user wrote is not part of it. */
interface SampleRun {
  id: string;
  model: string;
  /** Its place among the stored chats. */
  reply?: { chat: string; id: string };
  /** What an earlier run wrote. */
  before: readonly MessagePart[];
  startedAt: number;
  pace: number;
  title?: string;
  search?: { query: string; sources: readonly Source[] };
  links?: readonly string[];
  research?: readonly string[];
  /** The question that its steps on the computer are for. */
  computer?: string;
  folder?: boolean;
  document?: { name: string; step: string; result?: FolderResult; photo?: boolean; shortened?: FolderResult };
  /** Which of the samples it is that make new files. */
  creates?: number;
  /** What the app said of each new file. */
  answers?: readonly { at: number; text: string; error?: string }[];
  reasoning: string;
  text: string;
  truncated: boolean;
  verified: boolean;
  usage: Usage;
}

/** The pause between two chunks, in milliseconds. */
const PACE = 24;
const RUN = "demo.run.";
/** Kept apart from the run, so a stop from another tab, or before the start, always counts. */
const STOP = "demo.stop.";
const KEEP = 24 * 60 * 60 * 1000;
/** A step is not waited for after that. */
const RUN_TIME = 30 * 60 * 1000;

/** Shaped like a real one. Nothing in it can be mistaken for a measurement. */
const SAMPLE_PROOF = {
  facts: [
    { name: "Hardware", value: "Intel TDX (sample)" },
    { name: "Release", value: "chat 0.0.0-sample" },
    { name: "Compose hash", value: "sample-compose-hash" },
    { name: "OS image", value: "sample-os-image-hash" },
    { name: "Sealing key", value: "sample-key-digest" },
  ],
  evidence: { sample: true, note: "Made up for the demo. A real file holds the hardware quote, the release list entry and the sealing key.", quote: "sample" },
};

export function sampleService(options: SampleServiceOptions): ChatTransport {
  const { state, storage, chats } = options;
  const temporary = memoryValues();
  // The demo knows one letter. Like the service, it never saves the app token.
  const proofs = new Map<string, string>();
  const memoryRuns = new Set<string>();
  const place = (id: string) => memoryRuns.has(id) ? temporary : storage;
  void expire(storage, Date.now());

  const load = async (id: string) => {
    const saved = await place(id).getItem(RUN + id);
    const run: SampleRun | undefined = saved === null ? undefined : JSON.parse(saved);
    if (!run) return undefined;
    const stopped = Number(await place(id).getItem(STOP + id) ?? Infinity);
    return { run, events: until(timeline(run), stopped) };
  };
  /** Stores the whole reply, unless another tab did. */
  const finish = async (id: string) => {
    const { run, events } = await load(id) ?? {};
    const record = run?.reply && await chats.record(run.reply.chat, run.reply.id);
    if (!run || !record) return;
    const reply = decodeMessage(record.data) as AssistantMessage;
    if (reply.run.id !== id || reply.run.state !== "open") return;
    await write({ ...record, revision: record.revision + 1, data: encodeMessage(events!.reduce(applyEvent, reply)) });
  };
  const write = (record: Parameters<ChatStorage["write"]>[0]) =>
    chats.write(record).catch((error) => { if (!(error instanceof RevisionConflict)) throw error; });

  /** The files that the run gives, and what is saved of the computer. A real service does it once the reply is written. */
  const saveComputer = async (computer: string, { id, store }: Turn, files: (typeof computerSamples)[number]["files"], savedAt: number) => {
    for (const [name, make] of Object.entries(files)) await chats.writeFile?.(store!.chat, given(id, name), make());
    const record = await chats.record(computer, computer);
    if (record) await write({ ...record, revision: record.revision + 1, data: encode({ ...decode<StoredComputer>(record.data), files: { size: 48_200, savedAt } }) });
  };

  return {
    async verify(signal, report) {
      const checks: { id: ChannelCheckId; passed: boolean; detail: string }[] = [];
      const made = (id: ChannelCheckId, detail: string, passed = true) => {
        checks.push({ id, passed, detail });
        report({ at: Date.now(), checks: [...checks], ...SAMPLE_PROOF });
      };
      await wait(PACE * 10, signal);
      if (state() === "unreachable") throw new ChatError("network", "The service did not answer.");
      made("hardware", "Sample: Intel TDX quote, signature chain to the Intel root");
      await wait(PACE * 10, signal);
      if (state() === "checkFailed") {
        made("release", t("demo.badRelease"), false);
        throw new ChatError("verification", t("demo.badRelease"));
      }
      made("release", "Sample: compose hash, OS image and boot registers equal release 0.0.0");
      await wait(PACE * 10, signal);
      made("key", "Sample: SHA-256 of the sealing key equals the report's data");
    },

    listModels: async () => [...options.models()],

    keepPush: async () => {},
    forgetPush: async () => {},
    features: async () => ({ search: { provider: t("demo.provider"), perDay: 100, links: true }, research: { stepsPerDay: 18, maxSteps: 6 }, ...(options.computer !== false && { workspace: { maxFileBytes: 10 * 1024 * 1024, maxFiles: 10 } }), transcription: { model: "sample-speech", maxBytes: 10 * 1024 * 1024, maxSeconds: 600 }, shares: { page: "https://share.example.com", maxBytes: 20 * 1024 * 1024, maxDays: 30 }, reasoning: {}, documents: { write: true }, ...(options.folder && { folder: options.folder }), limit: { maxSeconds: 60, maxBytes: 16 * 1024 } }),

    // The steps that only read are settled when a sample starts. One that makes a file waits for the app.
    folder: options.folder ? async (id, _token, _signal, result) => {
      const { run, events } = await load(id) ?? {};
      const last = events?.at(-1)?.event;
      if (!run || last?.type !== "receipt" || events?.at(-2)?.event.type !== "tool") throw new ChatError("notFound", "Nothing is pending.");
      const answers = run.answers ?? [];
      const step = creationSamples[run.creates!]!.steps[answers.length]!;
      const pending = { step: stepId(id, answers.length), name: step.name, input: step.input, remaining_ms: 120_000 };
      if (result?.step === pending.step) await place(id).setItem(RUN + id, JSON.stringify({ ...run, answers: [...answers, { at: Date.now(), text: result.text, error: result.error }] } satisfies SampleRun));
      return { pending };
    } : undefined,

    async document(id, token, _signal, result) {
      const { run } = await load(id) ?? {};
      const item = run?.document;
      if (!run || !item || proofs.get(id) !== token || item.result) return {};
      if (result) {
        if (result.step === item.step) {
          if (item.photo && !item.shortened && !result.error) {
            item.shortened = result;
            item.step = crypto.randomUUID();
          } else {
            item.result = result;
            proofs.delete(id);
          }
          await place(id).setItem(RUN + id, JSON.stringify(run));
        }
        return {};
      }
      const input = item.name === "document_create"
        ? { text: samples.letter.text.split("\n").slice(3, -1).join("\n") }
        : item.shortened ? { old: "Thank you,", text: "![Water heater](heater.jpg)\n\nThank you," }
        : { old: "The water heater in the kitchen has had no hot water since Monday. I switched it off and on again, which did not help.", text: "There’s been no hot water since Monday." };
      return { pending: { ...item, input, remaining_ms: 120_000 } };
    },

    async transcribe({ data }, signal) {
      if (state() === "offline") throw new ChatError("network", "You are offline.");
      await wait(PACE * 40, signal);
      if (state() === "outOfCredit") throw new ChatError("quota", "Your credit is used up.");
      return { text: data.length ? t("demo.dictated") : "", receipt: { valid: state() !== "unverified" } };
    },

    async start(turn, signal) {
      if (!turn.store) memoryRuns.add(turn.id);
      const existing = await load(turn.id);
      if (existing) return { startedAt: existing.run.startedAt, created: false };
      if (await place(turn.id).getItem(STOP + turn.id)) return { startedAt: Date.now(), created: false };
      if (state() === "offline") throw new ChatError("network", "You are offline.");
      await wait(PACE * 10, signal);
      if (state() === "outOfCredit") throw new ChatError("quota", "Your credit is used up.");
      if (state() === "modelGone") throw new ChatError("modelUnavailable", "This model is not available. Choose another model.");
      const startedAt = Date.now();
      await storeStart({ ...chats, write }, turn, startedAt);
      const work = computerSampleFor(turn);
      if (work) await saveComputer(turn.computer!.chat, turn, work.files, startedAt);
      const run = record(turn, state(), startedAt);
      if (turn.document && run.document) proofs.set(turn.id, turn.document.token);
      await place(turn.id).setItem(RUN + turn.id, JSON.stringify(run));
      return { startedAt, created: true };
    },

    async *follow(id, after, signal) {
      for (let cursor = after; ;) {
        const { run, events } = await load(id) ?? {};
        if (!run || !events) {
          const stopped = await place(id).getItem(STOP + id);
          if (!stopped) throw new ChatError("notFound", "This reply is not kept any more.");
          return yield { cursor: after + 1, at: Number(stopped), event: { type: "end", state: "stopped" } };
        }
        if (state() === "offline") throw new ChatError("network", "The service did not answer.");
        const first = cursor === after ? snapshot(run, events, Date.now(), after) : undefined;
        for (const item of first ? [first] : events) {
          if (item.cursor <= cursor) continue;
          if (item.at > Date.now()) break;
          if (item.event.type === "end") await finish(id);
          yield item;
          cursor = item.cursor;
        }
        if (cursor >= events.at(-1)!.cursor && events.at(-1)?.event.type === "end") return;
        if (!first) await wait(PACE, signal);
      }
    },

    async cancel(id) {
      if (state() === "offline") throw new ChatError("network", "You are offline.");
      if (!await place(id).getItem(STOP + id)) await place(id).setItem(STOP + id, String(Date.now()));
      await finish(id);
    },

    // What a sample does is settled when it starts.
    steer: async () => {},

    async check({ valid }, _model, signal) {
      await wait(PACE * 20, signal);
      return valid ? { state: "verified" } : { state: "failed", detail: t("demo.badReceipt") };
    },
  };
}

const computerSampleFor = ({ computer, resume, messages }: Turn) => {
  const asked = messages.findLast(({ role }) => role === "user");
  return computer && !resume && asked ? computerSamples.find(({ prompt }) => prompt === textOf(asked)) : undefined;
};

/** The same at each visit. */
const stepId = (run: string, step: number) => `${run.slice(0, -2)}${String(step).padStart(2, "0")}`;

const given = (run: string, name: string) => `file-${run}-${name}`;

function record(turn: Turn, state: DemoState, startedAt: number): SampleRun {
  if (!turn.store && isMemoryAsk(turn.instructions)) {
    return {
      id: turn.id, model: turn.model, before: [], startedAt, pace: PACE, truncated: false, verified: true, usage: { inputTokens: 300, outputTokens: 10 }, reasoning: "",
      text: /Lisbon|里斯本/.test(textOf(turn.messages[0]!)) ? `ADD ${t("demo.memory")}` : "NONE",
    };
  }
  if (!turn.store && isRewriteAsk(turn.instructions)) {
    // A model that knows one sentence.
    const passage = /<passage>\n([^]*)\n<\/passage>/.exec(textOf(turn.messages[0]!))?.[1] ?? "";
    return {
      id: turn.id, model: turn.model, before: [], startedAt, pace: PACE, truncated: false, verified: state !== "unverified", usage: { inputTokens: 300, outputTokens: 30 }, reasoning: "",
      text: /as soon as possible/.test(passage) ? "Could you please send somebody to repair it this week?" : t("demo.rewritten"),
    };
  }
  const asked = turn.messages.findLast(({ role }) => role === "user")!;
  const computer = computerSampleFor(turn);
  const creates = turn.folder?.batches.includes("folder-create") ? creationSamples.findIndex(({ prompt }) => prompt === textOf(asked)) : -1;
  const sample = turn.plan ? planSample : turn.research ? { ...planSample, text: researchSample.text, reasoning: "" } : computer ? computer : creates >= 0 ? creationSamples[creates]! : turn.folder ? folderSample : turn.links && !turn.resume ? pageSample : turn.search && !turn.resume ? searchSample : sampleFor(textOf(asked), attachmentsOf(asked).map(({ name }) => name));
  const photo = textOf(asked) === "Shorten the letter and add a picture of the heater.";
  const action = turn.document && (textOf(asked) === "Write me a letter" ? "document_create"
    : turn.document.open && (photo || textOf(asked) === "Make the second paragraph shorter.") ? "document_edit" : undefined);
  const truncated = state === "cutOff" && !turn.resume;
  return {
    id: turn.id, model: turn.model,
    document: action && { name: action, step: crypto.randomUUID(), photo },
    reply: turn.store && { chat: turn.store.chat, id: turn.store.reply.id }, before: turn.resume ? turn.messages.at(-1)!.parts : [],
    startedAt, pace: PACE, truncated, verified: state !== "unverified",
    usage: { inputTokens: 400, outputTokens: 200 },
    title: turn.title ? action ? samples.letter.title : sample.title : undefined,
    research: turn.research,
    links: turn.resume || turn.research ? undefined : turn.links,
    search: turn.search && !turn.links && !turn.resume && !computer && !turn.folder ? searchSample.search : undefined,
    computer: computer?.prompt,
    folder: Boolean(turn.folder) && creates < 0,
    creates: creates < 0 ? undefined : creates,
    reasoning: turn.resume ? "" : thoughts(sample.reasoning ?? "", turn.thinking),
    text: sample.text.slice(turn.resume ? textOf(turn.messages.at(-1)!).length : 0, truncated ? Math.min(420, sample.text.length - 40) : undefined),
  };
}

/** Longer thinking says more, and so takes longer. */
function thoughts(usual: string, level: string | undefined) {
  if (level === "none" || level === "off") return "";
  if (level === "low" || level === "minimal") return /^.*?[.。]/.exec(usual)?.[0] ?? "";
  return level === "max" || level === "xhigh" ? [usual, t("demo.thinking")].filter(Boolean).join("\n\n") : usual;
}

const placeOf = (text: string) => ({ start: pageSample.read.text.indexOf(text), text });

/** Everything a run ever says and when: the same on each visit. */
function timeline({ id, document, startedAt, pace, title, search, links = [], research = [], computer, folder, creates, answers = [], reasoning, text, truncated, verified, usage }: SampleRun): RunEvent[] {
  const events: RunEvent[] = [];
  let at = startedAt + pace * 10;
  const add = (event: ReplyEvent, steps: number) => {
    at += steps * pace;
    events.push({ cursor: events.length + 1, at, event });
  };
  if (document) {
    const edit = (step: string, result?: FolderResult) => {
      add({ type: "tool", name: document.name, input: {}, call_id: step, usage }, 30);
      if (!result) return;
      add({ type: "tool_output", text: result.text }, 1);
      add({ type: "receipt", receipt: { valid: verified } }, 1);
      add({ type: "tool_result", error: result.error }, 1);
    };
    if (document.shortened) edit(document.shortened.step, document.shortened);
    edit(document.step, document.result);
    if (!document.result) return events;
    text = document.result.error ? "I couldn’t edit the document." : document.name === "document_create" ? "I drafted a letter asking your landlord to repair the water heater." : document.shortened ? "I shortened the letter and added the picture." : "I shortened the second paragraph to one sentence and kept the date.";
    reasoning = "";
  }
  for (const piece of chunks(reasoning)) add({ type: "reasoning", text: piece }, 1);
  if (search) {
    add({ type: "search", query: search.query, usage: { inputTokens: 300, outputTokens: 20 } }, 5);
    add({ type: "receipt", receipt: { valid: verified } }, 5);
    add({ type: "sources", sources: search.sources }, 55);
    at += 20 * pace;
  }
  for (const { thought = "", name, input, printed = [], output, error } of computer !== undefined ? computerSamples.find(({ prompt }) => prompt === computer)?.steps ?? [] : folder ? folderSample.steps : []) {
    for (const piece of chunks(thought)) add({ type: "reasoning", text: piece }, 4);
    add({ type: "tool", call_id: String(events.length), name, input, usage: { inputTokens: 300, outputTokens: 40 } }, 10);
    add({ type: "receipt", receipt: { valid: verified } }, 5);
    for (const text of printed) add({ type: "tool_output", text }, 15);
    add({ type: "tool_result", error, ...output, ...(output?.file && { file: { ...output.file, blob: given(id, output.file.name) } }) }, 15);
  }
  for (const [index, { name, input }] of creates === undefined ? [] : creationSamples[creates]!.steps.entries()) {
    add({ type: "tool", call_id: stepId(id, index), name, input, usage: { inputTokens: 300, outputTokens: 200 } }, 10);
    add({ type: "receipt", receipt: { valid: verified } }, 5);
    const answer = answers[index];
    if (!answer) {
      if (Date.now() > startedAt + RUN_TIME) events.push({ cursor: events.length + 1, at: startedAt + RUN_TIME, event: { type: "end", state: "failed", error: { kind: "timeout", message: "No answer came." } } });
      return events;
    }
    at = Math.max(at, answer.at);
    add({ type: "tool_output", text: answer.text }, 1);
    // The receipt is fetched in between.
    add({ type: "tool_result", error: answer.error }, 5);
  }
  research.forEach((title, index) => {
    const step = researchSample.steps[index % researchSample.steps.length]!;
    const results = step.found.map((title, place) => ({ title, url: `https://example.com/${index + 1}/${place + 1}` }));
    const called = () => add({ type: "receipt", receipt: { valid: verified } }, 5);
    add({ type: "step", index, title }, 5);
    add({ type: "search", query: step.query, usage: { inputTokens: 2000, outputTokens: 40 } }, 20);
    called();
    add({ type: "sources", sources: [], results }, 30);
    add({ type: "page", address: results[0]!.url, usage: { inputTokens: 4000, outputTokens: 40 } }, 20);
    called();
    add({ type: "page_read", read: { ...pageSample.read, n: index + 1, ...results[0]! } }, 40);
    called();
    add({ type: "notes", text: step.notes, usage: { inputTokens: 9000, outputTokens: 300 } }, 40);
  });
  if (research.length) add({ type: "outcome", done: research.length, of: research.length }, 0);
  links.slice(0, 2).forEach((address, index) => {
    add({ type: "page", address, usage: { inputTokens: 300, outputTokens: 20 } }, 5);
    add({ type: "receipt", receipt: { valid: verified } }, 5);
    add({ type: "page_read", ...(index ? { error: "signIn" } : { read: { ...pageSample.read, url: address } }) }, 55);
  });
  for (const piece of chunks(text)) add({ type: "text", text: piece }, 1);
  research.slice(0, 2).forEach((_, index) => add({ type: "passage", n: index + 1, ...placeOf(researchSample.steps[index]!.passage) }, 0));
  if (links.length) for (const passage of pageSample.passages) add({ type: "passage", n: 1, ...placeOf(passage) }, 0);
  add({ type: "finish", truncated }, 0);
  add({ type: "receipt", receipt: { valid: verified } }, 5);
  if (computer) at += 60 * pace;
  if (title) add({ type: "title", title }, 10);
  add({ type: "end", state: "done", usage }, 0);
  return events;
}

/** What is left of the events when the run is stopped at this time. After the reply's end it changes nothing. */
function until(events: readonly RunEvent[], stopped: number): readonly RunEvent[] {
  const end = events.findIndex(({ at }) => at > stopped);
  if (end < 0 || events.slice(0, end).some(({ event }) => event.type === "finish")) return events;
  // Another tab may have read a little past the stop, so the end comes after every other cursor.
  return [...events.slice(0, end), { cursor: events.length + 1, at: stopped, event: { type: "end", state: "stopped" } }];
}

/** The reply so far as one event, for someone who comes back. */
function snapshot(run: SampleRun, events: readonly RunEvent[], now: number, after: number): RunEvent | undefined {
  const last = events.findLast(({ at, event }) => at <= now && (event.type === "text" || event.type === "reasoning"));
  if (!last || last.cursor < after + (after ? 2 : 1)) return undefined;
  const { parts, responses } = events.filter(({ cursor }) => cursor <= last.cursor).reduce(applyEvent, {
    role: "assistant", id: "", parentId: "", createdAt: 0, model: "", status: "streaming", parts: run.before, responses: [{ runId: run.id, model: run.model }],
    run: { id: run.id, cursor: 0, at: run.startedAt, state: "open" },
  } satisfies AssistantMessage as AssistantMessage);
  return { ...last, event: { type: "snapshot", parts, responses } };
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
