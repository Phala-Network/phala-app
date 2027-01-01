// Messages not sent yet. Each is one record of this device, from the first letter until
// its chat has stored it: a draft, one that waits, or one on its way. No step writes
// more than one record, so closing the app at any moment loses nothing.
import type { Draft as OwnDraft } from "./engine";
import { type ChatRecord, type ChatStorage, inTurns, RevisionConflict } from "./storage";
import { utf8 } from "../service/bytes";
import { decode, encode } from "./stored";
import type { Attachment } from "./types";

type Draft = Required<Omit<OwnDraft, "research" | "suggested">> & Pick<OwnDraft, "research">;

export interface Unsent extends Draft {
  /** The id that the message has in its chat too. */
  state: "draft" | "waiting" | "sending";
  /** Where it was written: a chat, or the page of a new one. */
  place: string;
  /** The chat it goes to, as far as that is known. */
  chat?: string;
  order: number;
  /** The window whose field a draft is in: only that one writes it. Of an edit, the one that sent it last. */
  window?: string;
  /** Empty when the models were not known yet. */
  model?: string;
  /** Another window wrote it. Only the user can send it. */
  held?: true;
  /** The message that this is another wording of. */
  edits?: string;
  /** What this one took in. They count no more, and go before this one goes. */
  replaces?: readonly Taken[];
}
/** Enough of a message to ask whether it had arrived, and to take its words out again if so. */
export interface Taken { id: string; chat?: string; text: string; files: readonly string[] }

export const takenOf = ({ id, chat, text, attachments }: Unsent): Taken => ({ id, chat, text, files: attachments.map((part) => part.id) });

const GAP = "\n\n";
/** One after the other, as when a message that was not sent comes back into a field already written in. */
export const joinDrafts = (first: OwnDraft, second: OwnDraft) => ({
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

export const sameWords = (a: Draft, b: Draft) => a.text === b.text && a.research === b.research && a.attachments.length === b.attachments.length
  && a.attachments.every(({ id }, index) => b.attachments[index]?.id === id);
const images = (item?: Draft) => item?.attachments.filter((part) => part.type === "image") ?? [];

const ITEM = "item-";
const keyOf = (id: string) => ITEM + id;
export const lockOf = (id: string) => `send/${id}`;

/** What makes words a message of their own, which waits for the user. */
export const forked = () => ({ id: crypto.randomUUID(), state: "waiting" as const, held: true as const, window: undefined, edits: undefined });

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

/** `window`: the id of this one. */
export function createRecords(storage: ChatStorage, window: string) {
  const alone = storage.alone ?? inTurns();
  /** What this window knows of each record, to tell what another one changed. */
  const known = new Map<string, Unsent>();
  const revisions = new Map<string, number>();
  /** Where a picture is whose data is not at hand. Two messages can have the same one. */
  const pictures = new Map<string, Set<string>>();
  const isIn = (chat: string, item: Unsent) => { for (const { id } of images(item)) pictures.set(id, (pictures.get(id) ?? new Set()).add(chat)); };

  const parse = ({ data, chat, revision }: ChatRecord): Unsent => {
    const item = decode<Unsent>(data);
    if (typeof item.text !== "string" || !Array.isArray(item.attachments)) throw new Error("Unreadable draft");
    revisions.set(item.id, revision);
    isIn(chat, item);
    return item;
  };
  /** All that is there, but for what another one took in. */
  const readAll = async () => {
    const items = (await storage.heads()).flatMap((head) => {
      if (!head.chat.startsWith(ITEM)) return [];
      // Damaged, or from a newer version: left as it is.
      try { return [parse(head)]; } catch { return []; }
    });
    const replaced = new Set(items.flatMap(({ replaces = [] }) => replaces.map(({ id }) => id)));
    return items.filter(({ id }) => !replaced.has(id));
  };
  const read = async (id: string) => (await readAll()).find((item) => item.id === id);
  const pictureOf = async ({ id, dataUrl }: { id: string; dataUrl: string }) => {
    if (dataUrl) return dataUrl;
    for (const chat of pictures.get(id) ?? []) {
      const data = await storage.readBlob(chat, id);
      if (data) return data;
    }
    return undefined;
  };
  /** With its pictures. One that is gone stays without data. Rejects when one cannot be read now. */
  const fill = async (item: Unsent): Promise<Unsent> => ({ ...item, attachments: await Promise.all(item.attachments.map(async (part) =>
    part.type === "image" ? { ...part, dataUrl: await pictureOf(part) ?? "" } : part)) });

  const remove = async (id: string) => {
    await storage.remove({ chat: keyOf(id), any: true });
    known.delete(id);
    revisions.delete(id);
  };
  const put = async (item: Unsent) => {
    const { id } = item;
    const key = keyOf(id);
    const before = images(known.get(id));
    for (const part of images(item)) {
      const data = !before.some((other) => other.id === part.id) && await pictureOf(part);
      if (data) await storage.writeBlob(key, part.id, data);
    }
    const bare = item.attachments.map((part): Attachment => part.type === "image" ? { ...part, dataUrl: "" } : part);
    for (;;) {
      const revision = (revisions.get(id) ?? 0) + 1;
      try {
        await storage.write({ chat: key, id: key, revision, data: encode({ ...item, attachments: bare }) });
        revisions.set(id, revision);
        break;
      } catch (error) {
        if (!(error instanceof RevisionConflict)) throw error;
        revisions.set(id, error.current.revision);
      }
    }
    known.set(id, item);
    for (const taken of item.replaces ?? []) await remove(taken.id);
    // One that stays behind goes with the record.
    for (const part of before) if (!item.attachments.some((other) => other.id === part.id)) await storage.removeBlob(key, part.id).catch(() => {});
  };

  /** Turns what the versions before kept into records of their own. Returns the ids of those whose old record is still there. */
  const convert = async () => {
    const unfinished = new Set<string>();
    /** Whether a tab of that version wrote one more meanwhile. */
    let again = false;
    const pass = async () => {
      again = false;
      const heads = await storage.heads();
      for (const head of heads) {
        if (head.chat.startsWith(ITEM)) continue;
        let messages: readonly Unsent[];
        try { messages = await messagesIn(head); } catch { continue; }
        try {
          for (const message of messages) {
            isIn(head.chat, message);
            const there = heads.find(({ chat }) => chat === keyOf(message.id));
            if (!there) await put(message);
            // A tab of that version was still open, and changed it there.
            else if (!sameWords(parse(there), message)) await put({ ...message, id: await idOf(message.id + head.data), state: "waiting", held: true });
          }
          await storage.remove({ chat: head.chat, revision: head.revision });
        } catch (error) {
          if (error instanceof RevisionConflict) again = true;
          else for (const { id } of messages) unfinished.add(id);
        }
      }
    };
    await alone("old", async () => { do await pass(); while (again); });
    return unfinished;
  };

  return {
    alone, read, fill,
    /** Whether no other window can have this message. */
    owns(id: string) {
      const item = known.get(id);
      return !item || (item.state === "draft" && item.window === window);
    },

    /** Whether its words are others than this window last read or wrote. */
    isChanged(item: Unsent) {
      const base = known.get(item.id);
      return Boolean(base && !sameWords(item, base));
    },

    /** Whether the device still has it, as far as this window knows. */
    has: (id: string) => known.has(id),

    /** This window shows it from now on. `mine`: it holds the lock of the one that wrote this draft, and goes on with it. */
    take(item: Unsent, mine?: true) { known.set(item.id, mine ? { ...item, window } : item); },

    /** All that waits on this device. `whole`: nothing is left that could be read later. */
    async load() {
      const unfinished = await convert();
      // One may be without its picture for now. It does not go before that can be read.
      const messages = await Promise.all((await readAll()).filter(({ id }) => !unfinished.has(id)).map((item) => fill(item).catch(() => item)));
      return { messages: messages.sort((a, b) => a.order - b.order), whole: !unfinished.size };
    },

    /**
     * Writes a message as this window has it, or removes it. `mine`: this window holds its lock.
     * If another window changed, sent or removed it meanwhile, that one's stays, and new words
     * become a message of their own. Then it returns both, as far as they are there.
     */
    async save(id: string, next: Unsent | undefined, mine: boolean): Promise<{ now?: Unsent; fork?: Unsent } | undefined> {
      const base = known.get(id);
      const write = async () => {
        if (next && (next.state !== "draft" || next.text.trim() || next.attachments.length)) return put(next);
        for (const taken of (next ?? base)?.replaces ?? []) await remove(taken.id);
        await remove(id);
      };
      let done = false;
      let now: Unsent | undefined;
      const attempt = async () => {
        now = await read(id);
        // An edit that came back has the state that it has when another window sends it.
        if (!base || now?.state !== base.state || now.window !== base.window || !sameWords(now, base)) return;
        await write();
        done = true;
      };
      // Whoever learns that one on its way arrived removes it.
      if (!base || this.owns(id) || (base.state === "sending" && !next)) {
        await write();
        return undefined;
      }
      if (mine) await attempt();
      else await alone(lockOf(id), attempt, true);
      if (done) return undefined;
      now ??= await read(id);
      if (now) now = await fill(now).catch(() => now!);
      const fork: Unsent | undefined = !next || sameWords(next, base) || (now && sameWords(next, now)) ? undefined : { ...next, ...forked() };
      if (fork) await put(fork);
      if (!now) known.delete(id);
      return { now, fork };
    },

    /** Removes all that `isGone` names, also what this window never saw. */
    async removeAll(isGone: (item: Unsent) => boolean) {
      for (const head of await storage.heads()) {
        if (!head.chat.startsWith(ITEM)) continue;
        let item: Unsent;
        try { item = parse(head); } catch { continue; }
        if (isGone(item)) await remove(item.id);
      }
    },
  };
}
