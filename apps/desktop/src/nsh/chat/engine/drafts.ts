// Messages not sent yet. They stay on this device, and one that was sent stays
// until its chat has stored it, so closing the app at any moment loses nothing.
import type { Draft as OwnDraft } from "./engine";
import { type ChatStorage, RevisionConflict } from "./storage";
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
}

/** What one place holds: a chat, or the page of a new one. */
export interface Kept {
  /** A draft put aside by another window keeps this id when its writer queues it. */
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
// A damaged record or one from a newer app keeps its own key and pictures.
const RECOVERY = "recovery-";
const placeOf = (key: string) => key.startsWith(RECOVERY) ? key.slice(RECOVERY.length) : key;
function readDraft(data: string) {
  const draft = decode<Kept>(data);
  if (typeof draft.text !== "string" || !Array.isArray(draft.queue) || !Array.isArray(draft.sending)
    || !Array.isArray(draft.attachments) || [...draft.sending, ...draft.queue].some((item) => !Array.isArray(item.attachments))) {
    throw new Error("Unreadable draft");
  }
  return draft;
}
const images = (draft: Kept) => attachmentsIn(draft).filter((part) => part.type === "image");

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
  const queue = merged.filter((item) => !item.held || !same(base, item) || base.queue.some(({ id }) => item.id === id));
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

  const open = async (place: string) => {
    const head = await storage.record(place, place);
    return { place, head, current: head ? readDraft(head.data) : empty };
  };
  const change = async (key: string, update: (current: Kept) => Kept) => {
    const save = async () => {
      for (;;) {
        const { place, head, current } = await open(key).catch(() => open(RECOVERY + key));
        const kept = update(current);
        if (kept === current) return;
        const used = images(kept);
        const before = images(current);
        const bare = (attachments: readonly Attachment[]) => attachments.map((part) => part.type === "image" ? { ...part, dataUrl: "" } : part);
        const all = <T extends Draft>(messages: readonly T[]) => messages.map((message) => ({ ...message, attachments: bare(message.attachments) }));
        const data = encode({ ...kept, attachments: bare(kept.attachments), sending: all(kept.sending), queue: all(kept.queue) });
        if (data === head?.data) return;
        try {
          if (isEmpty(kept)) {
            if (!head) return;
            await storage.remove({ chat: place, draftRevision: head.revision });
          } else {
            for (const { id, dataUrl } of used) if (!before.some((part) => part.id === id)) await storage.writeBlob(place, id, dataUrl);
            await storage.write({ chat: place, id: place, revision: (head?.revision ?? 0) + 1, data });
          }
        } catch (error) {
          if (error instanceof RevisionConflict) continue;
          throw error;
        }
        for (const { id } of before) if (!used.some((part) => part.id === id)) await storage.removeBlob(place, id);
        return;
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
      const queue = next.queue.map((item) => {
        const before = base.queue.find(({ id }) => id === item.id);
        if (!before || before.text === item.text || current.queue.some(({ id }) => id === item.id)) return item;
        const id = crypto.randomUUID();
        recovered.set(item.id, id);
        return { ...item, id, held: true as const };
      });
      local = { ...next, queue };
      const attachments = current.attachments.filter((part) => !missing.has(part.id));
      return merge(base, local, { ...current, attachments });
    });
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
    for (const { chat: place, data } of await storage.heads()) {
      try {
        const kept = readDraft(data);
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
