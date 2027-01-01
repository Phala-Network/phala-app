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
}

/** What one place holds: a chat, or the page of a new one. */
export interface Kept {
  text: string;
  attachments: readonly Attachment[];
  research?: true;
  sending: readonly Sending[];
  queue: readonly Queued[];
}

interface DraftsOptions {
  /** Of this device only, and encrypted. Each place is a chat of its own in it. */
  storage: ChatStorage;
  /** Whether a chat has stored this message. */
  isStored: (chat: string, messageId: string) => Promise<boolean>;
  /** Whether a chat still has this message, so that an edit of it has its place. */
  isThere: (chat: string, messageId: string) => Promise<boolean>;
  /** The pause between two writes of one place, in milliseconds. */
  pause?: number;
}

/** The messages that never arrived, in their order. */
interface Lost {
  /** Those that are another wording of a message that is still there. */
  edits: readonly Sending[];
  /** All others. */
  others: readonly Sending[];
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

/** Takes out again what `joinDrafts` put in, unless the user changed it since. */
export const withoutDraft = <T extends Pick<Kept, "text" | "attachments">>(from: T, { text, attachments }: Pick<Kept, "text" | "attachments">): T => ({
  ...from,
  text: text.trim() ? `${GAP}${from.text}${GAP}`.replace(`${GAP}${text}${GAP}`, GAP).slice(GAP.length, -GAP.length) : from.text,
  attachments: from.attachments.filter(({ id }) => !attachments.some((part) => part.id === id)),
});

export function createDrafts({ storage, isStored, isThere, pause = 300 }: DraftsOptions) {
  const revisions = new Map<string, number>();
  /** The images stored for each place. */
  const images = new Map<string, Set<string>>();
  /** What is not written yet. */
  const waiting = new Map<string, Kept>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let writes = Promise.resolve();

  const clear = async (place: string) => {
    await storage.remove({ chat: place, any: true });
    revisions.delete(place);
    images.delete(place);
  };

  const write = async (place: string, kept: Kept) => {
    if (isEmpty(kept)) return clear(place);
    const used = attachmentsIn(kept).filter((part) => part.type === "image");
    // A picture that was taken off must not stay behind.
    if ([...images.get(place) ?? []].some((id) => !used.some((part) => part.id === id))) await clear(place);
    const stored = images.get(place) ?? new Set();
    images.set(place, stored);
    for (const { id, dataUrl } of used) {
      if (stored.has(id)) continue;
      await storage.writeBlob(place, id, dataUrl);
      stored.add(id);
    }
    const bare = (attachments: readonly Attachment[]) => attachments.map((part) => part.type === "image" ? { ...part, dataUrl: "" } : part);
    const all = <T extends Draft>(messages: readonly T[]) => messages.map((message) => ({ ...message, attachments: bare(message.attachments) }));
    const data = encode({ ...kept, attachments: bare(kept.attachments), sending: all(kept.sending), queue: all(kept.queue) });
    for (;;) {
      const revision = (revisions.get(place) ?? 0) + 1;
      try {
        await storage.write({ chat: place, id: place, revision, data });
        return void revisions.set(place, revision);
      } catch (error) {
        if (!(error instanceof RevisionConflict)) throw error;
        // Another tab wrote here. The one written in last counts.
        revisions.set(place, error.current.revision);
      }
    }
  };

  const inTurn = (task: () => Promise<void>) => {
    const written = writes.then(task);
    // Without room or a working storage, a draft lasts as long as the app is open.
    writes = written.catch(() => {});
    return written;
  };
  const enqueue = (place: string) => void inTurn(async () => {
    const kept = waiting.get(place);
    waiting.delete(place);
    if (kept) await write(place, kept);
  }).catch(() => {});

  /** With its pictures. One that is gone is left out. */
  const fill = async (place: string, attachments: readonly Attachment[]) => (await Promise.all(attachments.map(async (part) => {
    if (part.type !== "image") return [part];
    const dataUrl = await storage.readBlob(place, part.id).catch(() => undefined);
    if (!dataUrl) return [];
    images.set(place, (images.get(place) ?? new Set()).add(part.id));
    return [{ ...part, dataUrl }];
  }))).flat();

  const read = async () => {
    const found = new Map<string, Kept>();
    for (const { chat: place, revision, data } of await storage.heads()) {
      try {
        const kept = decode<Kept>(data);
        revisions.set(place, revision);
        const all = <T extends Draft>(messages: readonly T[]) => Promise.all(messages.map(async (message) => ({ ...message, attachments: await fill(place, message.attachments) })));
        found.set(place, { ...kept, attachments: await fill(place, kept.attachments), sending: await all(kept.sending), queue: await all(kept.queue) });
      } catch {
        // Written by another version: left as it is.
      }
    }
    return found;
  };

  return {
    /** What this device kept when the app closed, by place. Nothing is written before it is read. */
    load(): Promise<ReadonlyMap<string, Kept>> {
      const reading = writes.then(read);
      writes = reading.then(() => {}, () => {});
      return reading;
    },

    /** Which of these never arrived. This may have to wait for the service, and nothing else waits for it. */
    async lost(sending: readonly Sending[]): Promise<Lost> {
      const edits: Sending[] = [];
      const others: Sending[] = [];
      await Promise.all(sending.map(async (message) => {
        // Without an answer it comes back: a message seen twice is better than one lost.
        if (await isStored(message.chat, message.id).catch(() => false)) return;
        const isEdit = message.edits && await isThere(message.chat, message.edits).catch(() => true);
        (isEdit ? edits : others).push(message);
      }));
      const inOrder = (messages: readonly Sending[]) => sending.filter((message) => messages.includes(message));
      return { edits: inOrder(edits), others: inOrder(others) };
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

    /** Writes this now. Rejects when it could not be written. */
    replace(place: string, kept: Kept): Promise<void> {
      waiting.delete(place);
      return inTurn(() => write(place, kept));
    },

    /** Writes now all that waits, and resolves when that is done. */
    flush(): Promise<void> {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      for (const place of waiting.keys()) enqueue(place);
      return writes;
    },
  };
}
