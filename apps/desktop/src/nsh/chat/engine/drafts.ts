// Messages not sent yet. They stay on this device, and one that was sent stays
// until its chat has stored it, so closing the app at any moment loses nothing.
import type { Draft as OwnDraft } from "./engine";
import { type ChatRecord, type ChatStorage, RevisionConflict } from "./storage";
import { decode, encode } from "./stored";
import type { Attachment } from "./types";

type Draft = Required<Omit<OwnDraft, "research" | "suggested">> & Pick<OwnDraft, "research">;

/** A message on its way: in its chat here or about to be, and not known to be stored. */
export interface Sending extends Draft {
  chat: string;
  /** The message that this is another wording of. */
  edits?: string;
}

/** A message that waits for the reply before it, or for the proof of the connection. */
export interface Queued extends Draft {
  /** Empty when the models were not known yet. */
  model: string;
  /** A draft written in another window. Only the user can send it. */
  held?: true;
  /** The draft it was. Another window may have put a copy of that aside, under this id. */
  draftId?: string;
}

/** What one place holds: a chat, or the page of a new one. */
export interface Kept {
  /** A draft put aside by another window has this id in the queue. */
  draftId?: string;
  text: string;
  attachments: readonly Attachment[];
  research?: true;
  sending: readonly Sending[];
  queue: readonly Queued[];
}

interface DraftsOptions {
  /** Of this device only, and encrypted. Each place is a chat of its own in it. */
  storage: ChatStorage;
  /** The pause between two writes of one place, in milliseconds. */
  pause?: number;
  onFailure?: () => void;
  onRecovered?: (place: string, previous: string, id: string) => void;
}

const isEmpty = ({ text, attachments, sending, queue }: Kept) => !text.trim() && !attachments.length && !sending.length && !queue.length;
const attachmentsIn = ({ attachments, sending, queue }: Kept) => [attachments, ...[...sending, ...queue].map((message) => message.attachments)].flat();

const GAP = "\n\n";
/** One after the other, as when a message that was not sent comes back into a field already written in. */
export const joinDrafts = (first: OwnDraft, second: OwnDraft) => ({
  text: [first.text, second.text].filter((text) => text.trim()).join(GAP),
  attachments: [...first.attachments ?? [], ...second.attachments ?? []],
  ...(first.research || second.research) && { research: true as const },
});

const empty: Kept = { text: "", attachments: [], sending: [], queue: [] };
// Beside a place that cannot be read: damaged, from a newer app, or for a moment.
const RECOVERY = "recovery-";
/** What ties a place and the one beside it together, so that both can be joined once the place can be read. */
interface Ties {
  /** Beside: what the window had read of the place, to tell later what was changed. An earlier version did not note it. */
  base?: Kept;
  /** Beside: what other windows had read of the place and sent or removed since, by id. */
  gone?: readonly string[];
  /** Beside: a new one with each write. */
  version?: string;
  /** In the place: the version it has taken in. It counts no more, also if the app closed before it was removed. */
  joined?: string;
}
interface Opened {
  place: string;
  head?: ChatRecord;
  current: Kept;
  ties: Ties;
}
const placeOf = (key: string) => key.startsWith(RECOVERY) ? key.slice(RECOVERY.length) : key;
function readDraft(data: string) {
  const { base, gone, version, joined, ...draft } = decode<Kept & Ties>(data);
  if (typeof draft.text !== "string" || !Array.isArray(draft.queue) || !Array.isArray(draft.sending)
    || !Array.isArray(draft.attachments) || [...draft.sending, ...draft.queue].some((item) => !Array.isArray(item.attachments))) {
    throw new Error("Unreadable draft");
  }
  return { current: draft as Kept, ties: { base, gone, version, joined } };
}
const idsIn = ({ draftId, sending, queue }: Kept) => [draftId, ...[...sending, ...queue].map(({ id }) => id)].filter((id) => id !== undefined);
const images = (draft: Kept) => attachmentsIn(draft).filter((part) => part.type === "image");
/** Without the data of its pictures, which are kept apart. */
function bare(kept: Kept): Kept {
  const strip = <T extends Pick<Kept, "attachments">>(one: T): T => ({ ...one, attachments: one.attachments.map((part) => part.type === "image" ? { ...part, dataUrl: "" } : part) });
  return { ...strip(kept), sending: kept.sending.map(strip), queue: kept.queue.map(strip) };
}

/** Only apply additions, removals, edits and moves made here. Never reinsert a message another tab removed. */
function messages<T extends Draft>(base: readonly T[], next: readonly T[], current: readonly T[]): readonly T[] {
  const before = new Map(base.map((item) => [item.id, item]));
  const after = new Map(next.map((item) => [item.id, item]));
  const result = current.flatMap((item) => {
    const change = after.get(item.id);
    if (!change) return before.has(item.id) ? [] : [item];
    return [change === before.get(item.id) ? item : change];
  });
  // Removing an item or appending to the end must preserve moves made elsewhere.
  const retained = base.filter(({ id }) => after.has(id));
  const latest = new Map(result.map((item) => [item.id, item]));
  if (retained.every((item, index) => next[index]?.id === item.id)) {
    return [...result, ...next.slice(retained.length).filter(({ id }) => !latest.has(id))];
  }
  const ordered = next.flatMap((item) => latest.get(item.id) ?? (before.has(item.id) ? [] : [item]));
  return [...ordered, ...result.filter(({ id }) => !after.has(id))];
}

const same = (a: Kept, b: Pick<Kept, "text" | "research" | "attachments">) => a.text === b.text && a.research === b.research && a.attachments.length === b.attachments.length
  && a.attachments.every(({ id }, index) => b.attachments[index]?.id === id);

function merge(base: Kept, next: Kept, current: Kept): Kept {
  const sending = messages(base.sending, next.sending, current.sending);
  const merged = messages(base.queue, next.queue, current.queue);
  if (same(base, next)) return { ...current, sending, queue: merged };
  // Our last draft may itself have been put aside while we were still typing.
  const queue = merged.filter((item) => !item.held || !same(base, item) || next.queue.some(({ id }) => item.id === id));
  const { text, attachments, research } = current;
  if (!same(base, current) && !same(next, current) && (text.trim() || attachments.length)) {
    // Clearing the field after sending our draft must leave the other window's draft in place.
    if (!next.text.trim() && !next.attachments.length) return { ...current, sending, queue };
    return { ...next, sending, queue: [...queue, { id: current.draftId ?? crypto.randomUUID(), text, attachments, research, model: "", held: true }] };
  }
  return { ...next, sending, queue };
}

export function createDrafts({ storage, pause = 300, onFailure, onRecovered }: DraftsOptions) {
  /** What this window has seen, to tell what it changed. */
  const seen = new Map<string, Kept>();
  const waiting = new Map<string, Kept>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const missing = new Set<string>();
  let writes = Promise.resolve();

  const open = async (place: string): Promise<Opened> => {
    const head = await storage.record(place, place);
    return { place, head, ...head ? readDraft(head.data) : { current: empty, ties: {} } };
  };
  /** Pictures first, then the record, and only then what it needs no more. Pictures without data are `from` another place. */
  const commit = async ({ place, head, current }: Opened, kept: Kept, ties: Ties, from = place) => {
    const used = images(kept);
    const before = head ? images(current) : [];
    const revision = head?.revision ?? 0;
    if (isEmpty(kept) && !ties.base && !ties.gone?.length && !ties.joined) {
      if (!head) return;
      await storage.remove({ chat: place, draftRevision: revision });
    } else {
      const data = encode({ ...bare(kept), ...ties });
      if (data === head?.data) return;
      for (const { id, dataUrl } of used) {
        if (before.some((part) => part.id === id)) continue;
        const picture = dataUrl || await storage.readBlob(from, id).catch(() => undefined);
        if (picture) await storage.writeBlob(place, id, picture);
      }
      await storage.write({ chat: place, id: place, revision: revision + 1, data });
    }
    for (const { id } of before) if (!used.some((part) => part.id === id)) await storage.removeBlob(place, id);
  };
  /** Takes into the place what was written beside it while it could not be read. */
  const join = async (key: string, main: Opened): Promise<Opened> => {
    const beside = await open(RECOVERY + key).catch(() => undefined);
    // Without an answer, what was joined stays noted.
    if (!beside) return main;
    if (!beside.head) return { ...main, ties: {} };
    const { base = empty, gone = [], version = String(beside.head.revision) } = beside.ties;
    if (main.ties.joined !== version) {
      // What was left as it was is not a change: another window may have changed it since.
      const as = <T>(before: readonly T[], now: readonly T[]) => now.map((item) => before.find((other) => encode(other) === encode(item)) ?? item);
      const next = { ...beside.current, sending: as(base.sending, beside.current.sending), queue: as(base.queue, beside.current.queue) };
      const left = <T extends Draft>(all: readonly T[]) => all.filter(({ id }) => !gone.includes(id));
      const { draftId, sending, queue: waits } = main.current;
      const rest = { ...draftId && gone.includes(draftId) ? empty : main.current, sending: left(sending), queue: left(waits) };
      const whole = merge(base, next, rest);
      // Without the base one that has gone is still in the queue of the place.
      const queue = whole.queue.filter(({ id }) => !whole.sending.some((message) => message.id === id));
      await commit(main, { ...whole, queue }, { joined: version }, beside.place);
    }
    await commit(beside, empty, {});
    return { ...await open(key), ties: {} };
  };
  /** The place, or the one beside it while the place cannot be read. */
  const openAny = async (key: string): Promise<Opened> => {
    const main = await open(key).catch(() => undefined);
    if (main) return join(key, main);
    const beside = await open(RECOVERY + key);
    const base = beside.head ? beside.ties.base : seen.get(key);
    return {
      ...beside, current: beside.head ? beside.current : base ?? empty,
      ties: { base: base && !isEmpty(base) ? bare(base) : undefined, gone: beside.ties.gone, version: crypto.randomUUID() },
    };
  };
  /** `dropped`: the ids that this window no longer has. */
  const change = async (key: string, update: (current: Kept) => Kept, dropped: () => readonly string[] = () => []) => {
    const save = async () => {
      for (;;) {
        try {
          const opened = await openAny(key);
          const kept = update(opened.current);
          const { current, ties } = opened;
          // The place itself and what is beside it already tell the others.
          const gone = ties.version ? [...ties.gone ?? [], ...dropped().filter((id) => !idsIn(current).includes(id))] : undefined;
          if (kept !== current) await commit(opened, kept, { ...ties, gone });
          return;
        } catch (error) {
          if (!(error instanceof RevisionConflict)) throw error;
        }
      }
    };
    if (storage.alone) await storage.alone(key, save);
    else await save();
  };
  const write = async (place: string, next: Kept) => {
    const base = seen.get(place) ?? empty;
    // The other window may already have sent the old wording under its id.
    const recovered = new Map<string, string>();
    let local = next;
    await change(place, (current) => {
      recovered.clear();
      // The writer of a draft that was put aside may have moved it to the queue since.
      const movedTo = (copy: string) => current.queue.find(({ draftId }) => draftId === copy)?.id;
      const queue = next.queue.map((item) => {
        const before = base.queue.find(({ id }) => id === item.id);
        if (!before || before.text === item.text || current.queue.some(({ id }) => id === item.id)) return item;
        const id = movedTo(item.id) ?? crypto.randomUUID();
        recovered.set(item.id, id);
        return { ...item, id, held: true as const };
      });
      local = { ...next, queue };
      const attachments = current.attachments.filter((part) => !missing.has(part.id));
      const removed = base.queue.flatMap((item) => {
        const id = !next.queue.some((other) => other.id === item.id) && movedTo(item.id);
        return id ? [{ ...item, id }] : [];
      });
      return merge({ ...base, queue: [...base.queue, ...removed] }, local, { ...current, attachments });
    }, () => idsIn(base).filter((id) => !idsIn(local).includes(id)));
    seen.set(place, local);
    recovered.forEach((id, previous) => onRecovered?.(place, previous, id));
  };

  const inTurn = (task: () => Promise<void>) => {
    const written = writes.then(task);
    // Without room or a working storage, a draft lasts as long as the app is open.
    writes = written.catch(() => onFailure?.());
    return written;
  };
  const replace = (place: string, kept: Kept) => {
    waiting.delete(place);
    return inTurn(() => write(place, kept));
  };
  const enqueue = (place: string) => {
    const kept = waiting.get(place);
    if (kept) void replace(place, kept).catch(() => {});
  };

  /** With its pictures. One that is gone is left out. */
  const fill = async (place: string, attachments: readonly Attachment[]) => (await Promise.all(attachments.map(async (part) => {
    if (part.type !== "image") return [part];
    const dataUrl = await storage.readBlob(place, part.id).catch(() => undefined);
    if (!dataUrl) {
      missing.add(part.id);
      return [];
    }
    return [{ ...part, dataUrl }];
  }))).flat();

  const read = async () => {
    const found = new Map<string, Kept>();
    const isBeside = ({ chat }: ChatRecord) => chat !== placeOf(chat);
    let heads = await storage.heads();
    const beside = heads.filter(isBeside);
    // What cannot be joined now waits for the next write.
    for (const { chat } of beside) await change(placeOf(chat), (current) => current).catch(() => {});
    if (beside.length) heads = await storage.heads();
    // The place itself goes last, and so before the one beside it.
    for (const { chat: place, data } of [...heads.filter(isBeside), ...heads.filter((head) => !isBeside(head))]) {
      try {
        const { current: kept } = readDraft(data);
        const all = <T extends Draft>(messages: readonly T[]) => Promise.all(messages.map(async (message) => ({ ...message, attachments: await fill(place, message.attachments) })));
        found.set(placeOf(place), { ...kept, attachments: await fill(place, kept.attachments), sending: await all(kept.sending), queue: await all(kept.queue) });
      } catch {
        // Written by another version: left as it is.
      }
    }
    found.forEach((value, place) => seen.set(place, value));
    return found;
  };

  return {
    /** What this device kept when the app closed, by place. Nothing is written before it is read. */
    load(): Promise<ReadonlyMap<string, Kept>> {
      const reading = writes.then(read);
      writes = reading.then(() => {}, () => {});
      return reading;
    },

    /** Writes soon, and not at each letter. */
    keep(place: string, kept: Kept) {
      waiting.set(place, kept);
      if (timers.has(place)) return;
      timers.set(place, setTimeout(() => {
        timers.delete(place);
        enqueue(place);
      }, pause));
    },

    /** Even a tab that never saw another tab's pending edit can delete its original. */
    async remove(isGone: (message: Sending) => boolean, emptied: readonly string[]) {
      await this.flush();
      return inTurn(async () => {
        const places = new Set<string>();
        for (const { chat, data } of await storage.heads()) {
          try { readDraft(data); } catch { continue; }
          places.add(placeOf(chat));
        }
        for (const chat of places) await change(chat, (current) => {
          if (emptied.includes(chat)) return empty;
          if (!current.sending.some(isGone)) return current;
          return { ...current, sending: current.sending.filter((item) => !isGone(item)) };
        });
      });
    },

    /** Writes this now. Rejects when it could not be written. */
    replace,

    /** Writes now all that waits, and resolves when that is done. */
    flush(): Promise<void> {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      for (const place of waiting.keys()) enqueue(place);
      return writes;
    },
  };
}
