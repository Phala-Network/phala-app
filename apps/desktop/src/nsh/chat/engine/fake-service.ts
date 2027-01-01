// The service of tests.
import { applyEvent, beginRun } from "./reply";
import { type ChatStorage, memoryStorage } from "./storage";
import { decodeMessage, encodeMessage } from "./stored";
import { textOf } from "./tree";
import { type AssistantMessage, type ChannelProof, CHANNEL_CHECKS, ChatError, type ChatErrorKind, type ChatTransport, type ReplyEvent, type RunEvent, type Turn, type Usage } from "./types";

export const proof: ChannelProof = { at: 0, checks: CHANNEL_CHECKS.map((id) => ({ id, passed: true })), facts: [], evidence: {} };

/** This device trusts it, and it has nothing to give. A test adds what it is about. */
export const idleService = (own: Partial<ChatTransport> = {}): ChatTransport => ({
  verify: async (_signal, report) => report(proof),
  listModels: async () => [],
  features: async () => ({}),
  transcribe: async () => ({ text: "" }),
  keepPush: async () => {},
  forgetPush: async () => {},
  start: () => Promise.reject(new ChatError("network", "None.")),
  follow: () => { throw new ChatError("network", "None."); },
  cancel: async () => {},
  check: async () => ({ state: "verified" }),
  steer: async () => {},
  ...own,
});

/** Stores the start of a run: the question with the chat's summary, and the reply still to be written. The demo does the same. */
export async function storeStart(chats: ChatStorage, { id: runId, model, resume, compaction, store }: Turn, startedAt: number) {
  if (!store) return;
  const { chat, records, deleteAt, reply: { id, parentId, createdAt, baseRevision } } = store;
  const base = await chats.record(chat, id);
  if ((base?.revision ?? 0) !== baseRevision) throw new ChatError("conflict", "This chat was changed on another device.");
  for (const record of records) await chats.write(record);
  const reply: AssistantMessage = base && resume ? decodeMessage(base.data) as AssistantMessage : {
    role: "assistant", ...(compaction && { compaction }), id, parentId, createdAt, model, status: "streaming", parts: [], responses: [],
    run: { id: runId, cursor: 0, at: startedAt, state: "open" },
  };
  await chats.write({ chat, id, revision: baseRevision + 1, data: encodeMessage(beginRun(reply, { id: runId, startedAt })) });
  if (deleteAt !== undefined) await chats.setDeleteDates([{ chat, deleteAt }]);
}

interface FakeServiceOptions {
  verify?: () => Promise<void>;
  chats?: ChatStorage;
  /** What a run writes. When it throws, the run does not start. */
  answer?: (turn: Turn) => { text?: string; truncated?: boolean; usage?: Usage } | undefined;
}

/**
 * A service that stores what comes with a run and the replies as the contract
 * says, and keeps the runs whoever is reading. The test writes them event by
 * event, or gives an `answer` for each, which is whole at once.
 */
export function fakeService({ verify, chats = memoryStorage(), answer }: FakeServiceOptions = {}) {
  const runs: ReturnType<typeof newRun>[] = [];
  const cancelled: string[] = [];
  const failures: ChatError[] = [];
  /** Writes of a client to a reply that the service still writes. There must be none. */
  const refused: string[] = [];
  function newRun(turn: Turn) {
    const events: RunEvent[] = [];
    let over = false;
    const later = () => {
      let resolve = () => {};
      let reject = (_error: Error) => {};
      const promise = new Promise<void>((...settlers) => { [resolve, reject] = settlers; });
      return { promise, resolve, reject };
    };
    let change = later();
    const changed = (error?: Error) => {
      const { promise, resolve, reject } = change;
      change = later();
      promise.catch(() => {});
      if (error) reject(error);
      else resolve();
    };
    /** Resolves when the reply is stored. */
    let stored = Promise.resolve();
    const store = async () => {
      if (!turn.store) return;
      const { chat, reply: { id } } = turn.store;
      const record = await chats.record(chat, id);
      if (!record) return;
      const reply = events.reduce(applyEvent, decodeMessage(record.data) as AssistantMessage);
      await chats.write({ ...record, revision: record.revision + 1, data: encodeMessage(reply) });
    };
    return {
      turn, sent: turn.messages.map(textOf), events,
      /** Stores the reply so far, as the service does every few seconds. */
      save: store,
      get over() { return over; },
      get stored() { return stored; },
      push(...added: ReplyEvent[]) {
        for (const event of added) events.push({ cursor: events.length + 1, at: 1000 + events.length, event });
        changed();
      },
      end(state: "done" | "stopped" | "interrupted" = "done", usage?: Usage) {
        if (over) return;
        over = true;
        events.push({ cursor: events.length + 1, at: 1000 + events.length, event: { type: "end", state, usage } });
        stored = store().finally(changed);
        // The chat may be another by now.
        stored.catch(() => {});
      },
      fail(error: { kind: ChatErrorKind; message: string }) {
        over = true;
        events.push({ cursor: events.length + 1, at: 1000 + events.length, event: { type: "end", state: "failed", error } });
        stored = store().finally(changed);
      },
      /** Breaks the stream of whoever reads now; the run stays. */
      lose(error: Error = new ChatError("interrupted", "Lost.")) { changed(error); },
      async *read(after: number): AsyncGenerator<RunEvent> {
        for (let at = after; ;) {
          const next = change.promise;
          await stored;
          while (at < events.length) yield events[at++]!;
          if (over) return;
          await next;
        }
      },
    };
  }
  const known = (id: string) => runs.find(({ turn }) => turn.id === id);
  const transport = idleService({
    verify: async (_signal, report) => { await verify?.(); report(proof); },
    async start(turn) {
      const failure = failures.shift();
      if (failure && failure.kind !== "network") throw failure;
      const created = !known(turn.id) && !cancelled.includes(turn.id);
      if (created) {
        const whole = answer?.(turn);
        await storeStart(chats, turn, 1000);
        const run = newRun(turn);
        runs.push(run);
        if (whole) {
          run.push({ type: "text", text: whole.text ?? "Yes" }, { type: "finish", truncated: whole.truncated ?? false });
          run.end("done", whole.usage);
        }
      }
      if (failure) throw failure;
      return { startedAt: 1000, created };
    },
    follow(id, after) {
      const run = known(id);
      if (!run) throw new ChatError("notFound", "Unknown.");
      return run.read(after);
    },
    async cancel(id) {
      cancelled.push(id);
      known(id)?.end("stopped");
      await known(id)?.stored;
    },
    steer: async () => {},
    check: async ({ state }) => ({ state: state as "verified" | "failed" }),
  });
  /** The same chats, as a client may write them. */
  const storage: ChatStorage = {
    ...chats,
    async write(record) {
      const current = await chats.record(record.chat, record.id);
      const reply = current && record.chat !== record.id ? (JSON.parse(current.data).value as Partial<AssistantMessage>) : undefined;
      const run = reply?.run && known(reply.run.id);
      if (run && !run.over) {
        refused.push(record.id);
        throw new ChatError("busy", "The reply is still being written.");
      }
      return chats.write(record);
    },
  };
  return { transport, storage, chats, requests: runs, cancelled, failures, refused };
}
