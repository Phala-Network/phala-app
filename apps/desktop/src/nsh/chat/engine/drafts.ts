// Messages not sent yet. Each is one record of this device, from the first letter until
// its chat has stored it: a draft, one that waits, or one on its way. No step writes
// more than one record, so closing the app at any moment loses nothing. Each belongs to
// one window: whoever holds the lock of that window shows it, writes it and removes it.
import type { Draft as OwnDraft } from "./engine";
import { type ChatRecord, type ChatStorage, inTurns, RevisionConflict } from "./storage";
import { utf8 } from "../service/bytes";
import { decode, encode } from "./stored";
import { type Attachment, ChatError } from "./types";

type Draft = Required<Omit<OwnDraft, "research" | "computer" | "withComputer" | "folders">> & Pick<OwnDraft, "research" | "folders">;

export interface Unsent extends Draft {
  /** The id that the message has in its chat too. */
  state: "draft" | "waiting" | "sending";
  /** Where it was written: a chat, or the page of a new one. */
  place: string;
  /** The chat it goes to, as far as that is known. */
  chat?: string;
  order: number;
  /** Of a draft, `false` turns the computer off for the new chat that it begins. Once sent it is what was chosen then, and unset only while the settings were not read. */
  computer?: boolean;
  /** Empty when the models were not known yet. */
  model?: string;
  /** The reply this question waits for. */
  queued?: { after: string };
  /** Written in a window that closed, beside the draft here. Only the user can send it. */
  held?: true;
  /** The message that this is another wording of. */
  edits?: string;
  /** What this one took in. They count no more, and go before this one goes. */
  replaces?: readonly Taken[];
}
/** A message as it is on the device. Without an owner none is written: `put` takes no other, and `save` alone names this window. */
interface Stored extends Unsent {
  /** The window that it belongs to. */
  window: string;
}
/** Enough of a message to ask whether it had arrived, and to take its words out again if so. */
export interface Taken {
  id: string;
  chat?: string;
  text: string;
  files: readonly string[];
  /** The one that was taken in, or 0 if none was kept. A later one has other words, and stays. Unset in what older versions wrote. */
  revision?: number;
}

/** Whether this is a note of that very record. */
const isNoteOf = (note: Taken, { revision, item }: { revision: number; item: Unsent }) => note.id === item.id && (note.revision ?? revision) === revision;

export const takenOf = ({ id, chat, text, attachments }: Unsent): Taken => ({ id, chat, text, files: attachments.map((part) => part.id) });

const GAP = "\n\n";
/** One after the other, as when a message that was not sent comes back into a field already written in. */
export const joinDrafts = (first: Pick<OwnDraft, "text" | "attachments" | "research">, second: Pick<OwnDraft, "text" | "attachments" | "research">) => ({
  text: [first.text, second.text].filter((text) => text.trim()).join(GAP),
  attachments: [...first.attachments ?? [], ...second.attachments ?? []],
  ...(first.research || second.research) && { research: true as const },
});
const without = (all: string, text: string) => {
  const framed = GAP + all + GAP;
  const at = text.trim() ? framed.indexOf(GAP + text + GAP) : -1;
  return at < 0 ? all : (framed.slice(0, at) + framed.slice(at + GAP.length + text.length)).slice(GAP.length, -GAP.length);
};
/** Takes out again what `joinDrafts` put in, unless the user changed it since. Another one may have been put before it. */
export const withoutTaken = <T extends Pick<Draft, "text" | "attachments">>(from: T, { text, files }: Taken): T => ({
  ...from,
  text: without(from.text, text),
  attachments: from.attachments.filter(({ id }) => !files.includes(id)),
});

const sameWords = (a: Draft, b: Draft) => a.text === b.text && a.research === b.research && a.attachments.length === b.attachments.length
  && a.attachments.every(({ id }, index) => b.attachments[index]?.id === id);
const images = (item?: Draft) => item?.attachments.filter((part) => part.type === "image") ?? [];

const ITEM = "item-";
export const SESSION = "session-";
const earlier = (key: string) => !key.startsWith(ITEM) && !key.startsWith(SESSION) && !key.startsWith("write-");
const keyOf = (id: string) => ITEM + id;
/** Held by a window while it lives. */
export const lockOf = (window: string) => `window/${window}`;
/** The window of what the versions before kept. It is always closed. */
const OLD = "old";

/** What the versions before kept of one place, in one record. */
interface Before extends Draft { sending: readonly Unsent[]; queue: readonly Unsent[] }
/** An id for what had none: the same each time it is made of the same. */
async function idOf(text: string) {
  const hex = [...new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(text)))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
async function messagesIn({ chat: place, revision, data }: ChatRecord): Promise<readonly Unsent[]> {
  const { sending, queue, text, attachments, research } = decode<Before>(data);
  const chat = place === "new" ? undefined : place;
  const all: Unsent[] = [...sending.map((message) => ({ ...message, state: "sending" as const })), ...queue.map((message) => ({ chat, ...message, state: "waiting" as const }))]
    .map((message, order) => ({ ...message, place, order }));
  return text.trim() || attachments.length ? [...all, { id: await idOf(`${place} ${revision} ${data}`), place, chat, order: 0, state: "draft", text, attachments, research }] : all;
}

/** A window holds its own lock for life. A second window can take what it left only under that same lock. */
export function draftWindow(storage: ChatStorage, window: string) {
  const alone = storage.alone ?? inTurns();
  const take = (other: string, work: () => Promise<void>, ifFree?: true) => (storage.recover ?? alone)(lockOf(other), work, ifFree);
  const hold = (until: Promise<void>, ifFree?: true) => new Promise<boolean>((resolve, reject) => {
    alone(lockOf(window), () => { resolve(true); return until; }, ifFree).then(() => resolve(false), reject);
  });
  return { alone, take, hold, holder: storage.holder };
}

/** `window`: the id of this one. */
export function createRecords(storage: ChatStorage, window: string) {
  /** The messages of this window, and those that it goes on with, as they are on the device. */
  const known = new Map<string, { revision: number; item: Stored }>();
  /** What is being written just now. It may be on the device already. */
  let writing: Stored | undefined;
  /** The record that a picture is with, if not with that of its message or of one that the message took in. */
  const places = new Map<string, string>();

  const readAll = async () => {
    const heads = await storage.heads();
    const items = heads.flatMap(({ chat, revision, data }) => {
      if (!chat.startsWith(ITEM)) return [];
      // Damaged, or from a newer version: left as it is.
      try {
        const item = decode<Unsent & Partial<Stored>>(data);
        return typeof item.text === "string" && Array.isArray(item.attachments) ? [{ revision, item: { ...item, window: item.window ?? OLD } }] : [];
      } catch { return []; }
    });
    return { heads, items: items.sort((a, b) => b.item.order - a.item.order) };
  };
  /** Rejects when it cannot be read now: then nothing that names it is written, and nothing that has it is removed. */
  const pictureOf = async ({ id: message, replaces = [] }: Unsent, { id, dataUrl }: { id: string; dataUrl: string }) => {
    let data: string | undefined = dataUrl;
    for (const place of [...[message, ...replaces.map((taken) => taken.id)].map(keyOf), places.get(id)]) data ||= place && await storage.readBlob(place, id);
    return data;
  };
  /** With its pictures. One that is gone stays without data. Rejects when one cannot be read now. */
  const fill = async (item: Unsent): Promise<Unsent> => ({ ...item, attachments: await Promise.all(item.attachments.map(async (part) =>
    part.type === "image" ? { ...part, dataUrl: await pictureOf(item, part) || "" } : part)) });

  const isKnown = (note: Taken) => { const there = known.get(note.id); return Boolean(there && isNoteOf(note, there)); };
  /** What it took in, each as it was then: another window can write one anew under the same id. */
  const notesOf = ({ id, replaces = [] }: Unsent): readonly Taken[] => replaces.map((one) => ({
    ...one, revision: one.revision ?? known.get(id)?.item.replaces?.find((before) => before.id === one.id)?.revision ?? known.get(one.id)?.revision ?? 0,
  }));

  const put = async (item: Stored, before?: { revision: number; item: Stored }) => {
    const key = keyOf(item.id);
    const notes = notesOf(item);
    const replaces = notes.length ? notes : undefined;
    let missed: { error: unknown } | undefined;
    for (const part of images(item)) {
      // One that it took in goes only once its pictures are here.
      const isThere = notes.some((one) => isKnown(one) && one.files.includes(part.id));
      if (!isThere && images(before?.item).some(({ id }) => id === part.id)) continue;
      try {
        const data = await pictureOf(item, part);
        if (data) await storage.writeBlob(key, part.id, data);
      } catch (error) {
        if (!isThere) throw error;
        missed = { error };
      }
    }
    // One that is written again after its removal does not count from 1 again, or a page that knows the one before could follow it.
    const revision = before ? before.revision + 1 : Date.now();
    const bare = item.attachments.map((part): Attachment => part.type === "image" ? { ...part, dataUrl: "" } : part);
    writing = item;
    await storage.write({ chat: key, id: key, revision, data: encode({ ...item, attachments: bare, replaces }), follows: Boolean(before) }).finally(() => { writing = undefined; });
    known.set(item.id, { revision, item: { ...item, replaces } });
    // The words are kept. What it took in stays until the next try.
    if (missed) throw missed.error;
  };
  /** Does a write or removal that holds only for the revision this window knows. Returns false when another window has the message now, or removed it. */
  const fenced = async (id: string, work: (before?: { revision: number; item: Stored }) => Promise<void>) => {
    for (;;) {
      try {
        await work(known.get(id));
        return true;
      } catch (error) {
        if (!(error instanceof RevisionConflict || (error instanceof ChatError && error.kind === "notFound"))) throw error;
        const now = (await readAll()).items.find(({ item }) => item.id === id);
        if (now?.item.window !== window) return false;
        known.set(id, now);
      }
    }
  };
  /** `noted`: the revision of one that was taken in. A later one stays, also when it was read meanwhile. */
  const remove = async (id: string, noted?: number) => {
    const isLater = () => noted !== undefined && known.get(id)?.revision !== noted;
    const isOwn = !known.has(id) || await fenced(id, async (before) => { if (!isLater()) await storage.remove({ chat: keyOf(id), revision: before!.revision }); });
    if (isOwn && !isLater()) known.delete(id);
    return isOwn;
  };

  /** Turns what the versions before kept into records of their own. Tells whether all of it was, or the ids of which are not. */
  const convert = async () => {
    const unfinished = new Set<string>();
    /** Whether a tab of that version wrote one more meanwhile. */
    let again = true;
    while (again) {
      again = false;
      unfinished.clear();
      const heads = await storage.heads();
      for (const { chat, revision, data } of heads) {
        if (!earlier(chat)) continue;
        let messages: readonly Unsent[];
        try { messages = await messagesIn({ chat, id: chat, revision, data }); } catch { continue; }
        try {
          for (const message of messages) {
            for (const { id } of images(message)) places.set(id, chat);
            const there = heads.find((head) => head.chat === keyOf(message.id));
            // A tab of that version was still open, and changed it there.
            const isOther = there && !sameWords(decode<Unsent>(there.data), message);
            if (!there || isOther) await put({ ...message, window: OLD, ...isOther && { id: await idOf(message.id + data) }, ...isOther && message.state !== "draft" && { state: "waiting", held: true } })
              // It was made already.
              .catch((error) => { if (!(error instanceof RevisionConflict)) throw error; });
          }
          await storage.remove({ chat, revision, data });
        } catch (error) {
          if (error instanceof RevisionConflict) again = true;
          else for (const { id } of messages) unfinished.add(id);
        }
      }
    }
    return unfinished;
  };

  return {
    ...draftWindow(storage, window), fill,
    /** The other windows that something on this device belongs to. The last one that wrote comes first. */
    async windows() {
      const { heads, items } = await readAll();
      return new Set([...items.map(({ item }) => item.window), ...heads.some(({ chat }) => earlier(chat)) ? [OLD] : []].filter((other) => other !== window));
    },
    /** What a closed window left, the newest first. Whoever asks holds its lock, until none of it `isLeft`. `whole`: nothing is there that could be read later. */
    async left(other: string) {
      const unfinished = other === OLD ? await convert() : undefined;
      const { items } = await readAll();
      const messages: Unsent[] = [];
      for (const one of items) {
        const { item } = one;
        if (item.window !== other || unfinished?.has(item.id)) continue;
        known.set(item.id, one);
        // What it took in is removed with it, whichever closed window had that.
        for (const there of items) if (!known.has(there.item.id) && item.replaces?.some((note) => isNoteOf(note, there))) known.set(there.item.id, there);
        // The one that took it in removes it, once it has its pictures too.
        if (items.some(({ item }) => item.replaces?.some((note) => isNoteOf(note, one)))) continue;
        // One may be without its picture for now. It does not go before that can be read.
        messages.push(await fill(item).catch(() => item));
      }
      return { messages, whole: !unfinished?.size };
    },
    has: (id: string) => known.has(id),
    isLeft: (id: string) => known.has(id) && known.get(id)!.item.window !== window,

    /** Those of them that a start after this one offers again. One that another of them took in comes back in that one. */
    comingBack(replaces: readonly Taken[]) {
      const all = replaces.filter(isKnown);
      return all.filter((one) => !all.some(({ id }) => known.get(id)!.item.replaces?.some((note) => note.id === one.id)));
    },
    /** Whether the device has other words of it, or none. */
    isNew(message: Unsent) {
      const before = known.get(message.id);
      return !before || !sameWords(before.item, message);
    },
    /** Whether a start after this one could offer something else than a message that has gone, if that is not noted first: what it took in, what it said before it was changed in the queue, or all of it as nobody would look for it in its chat. */
    mustNote(message: Unsent) {
      return [known.get(message.id)?.item, writing].some((before) => before?.id === message.id && (before.chat !== message.chat || (before.state === "waiting" && (before.queued || !sameWords(before, message)))))
        || Boolean(message.replaces?.some((taken) => known.has(taken.id)));
    },

    /** Writes a message, or removes it. Returns false when it, or one that it took in, belongs to another window now. That one stays as it is. */
    async save(id: string, next: Unsent | undefined) {
      const taken = [...next ? notesOf(next) : [], ...known.get(id)?.item.replaces ?? []].filter(isKnown).map(({ id }) => ({ id, revision: known.get(id)!.revision }));
      const isKept = next && (next.state !== "draft" || next.text.trim() || next.attachments.length);
      if (isKept) {
        const before = images(known.get(id)?.item);
        if (!await fenced(id, (known) => put({ ...next, window }, known))) return false;
        // One that stays behind goes with the record.
        for (const part of before) if (!next.attachments.some((other) => other.id === part.id)) await storage.removeBlob(keyOf(id), part.id).catch(() => {});
      }
      let isOwn = true;
      // What it took in goes first. If that fails it stays, or those words would come back.
      for (const one of taken) isOwn = await remove(one.id, one.revision) && isOwn;
      if (!isKept) isOwn = await remove(id) && isOwn;
      return isOwn;
    },
    /** Takes all off this device, whichever window it belongs to. */
    async clear() {
      for (const { chat } of await storage.heads()) await storage.remove({ chat, any: true });
      known.clear();
    },
  };
}
