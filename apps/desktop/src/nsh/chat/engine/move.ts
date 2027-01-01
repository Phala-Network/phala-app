// Takes over the chats of the old RedPill Chat, as often as the user likes: what is here stays as it is, and
// only what is missing is added. Each chat is read back from the service and compared with what it came from.
import type { OldChat, OldMessage } from "./import-redpill";
import type { Records } from "./records";
import type { Chats } from "./state";
import { type ChatStorage, MAX_RECORD, RevisionConflict } from "./storage";
import { decodeMessage, encodeMessage } from "./stored";
import { activePath } from "./tree";
import { ChatError, type Conversation, type Message } from "./types";
import { utf8 } from "../service/bytes";

/** Why a chat was left as it is. `deleted`, `binned`: by the user, here. `differs`: what the service has is not what was sent. */
export type LeftOut = "deleted" | "binned" | "tooLarge" | "refused" | "unread" | "differs";

export interface Moved {
  /** Chats that are new here. */
  added: number;
  /** Chats that were here and got messages. */
  grown: number;
  /** Chats of which everything was here. */
  same: number;
  /** Messages that are new here. */
  messages: number;
  leftOut: { title: string; why: LeftOut }[];
  /** All chats had their turn. Otherwise `stopped` says why, if the user did not end it. */
  whole: boolean;
  stopped?: ChatError;
}

/** What sealing and the form of a record add, at most. */
const AROUND = 1024;
/** So many chats at a time: the service works on so many requests of a person. */
const LANES = 3;

interface MoveOptions {
  storage: ChatStorage;
  chats: Chats;
  records: Records;
  /** Stores what was changed of a chat in the list. */
  save: (id: string) => void;
  /** Chats that were added come into the list. */
  list: (chats: Conversation[]) => void;
}

export function createMove({ storage, chats: { state, find, change }, records, save, list }: MoveOptions) {
  /** One chat. Nothing of it shows before all of it is stored: what describes the chat goes last. */
  const moveChat = async (old: OldChat, project: string | undefined): Promise<{ added: number; isNew: boolean } | LeftOut> => {
    const here = state().conversations.find(({ imported }) => imported?.from === "RedPill" && imported.id === old.id);
    if (here?.binnedUntil) return "binned";
    const id = here?.id ?? await storage.idFor(`RedPill chat ${old.id}`);
    await storage.sync?.(id);
    const stored = await storage.records([id]);
    if (stored.partial?.has(id)) {
      // What is missing would be added once more.
      if (stored.failure) throw stored.failure;
      return "unread";
    }
    const there = new Map<string, Message>();
    try {
      for (const record of stored) if (record.id !== id) there.set(record.id, decodeMessage(record.data));
    } catch {
      return "unread";
    }
    const known = new Map([...there.values()].flatMap((message) => message.origin ? [[message.origin.id, message] as const] : []));
    const nameOf = async (name: string) => {
      try {
        return await storage.idFor(name, id);
      } catch (error) {
        if (!here && error instanceof ChatError && error.kind === "conflict") return undefined;
        throw error;
      }
    };

    /** The ids here of the old ones, those of messages that are here already included. */
    const places = new Map<string, string>();
    const missing: { message: OldMessage; id: string; origin: NonNullable<Message["origin"]> }[] = [];
    for (const message of old.messages) {
      const { origin } = message;
      const same = known.get(origin.id);
      const place = same?.id ?? await nameOf(origin.id);
      if (!place) return "deleted";
      places.set(message.id, place);
      if (same) {
        if (!same.origin!.hash || same.origin!.hash === origin.hash) continue;
        // It was changed in the old app since. What is here may have been changed too, so both stay.
        const version = `${origin.id}#${origin.hash}`;
        const other = (await nameOf(version))!;
        if (!known.has(version) && !there.has(other)) missing.push({ message, id: other, origin: { id: version, hash: origin.hash } });
      } else if (!there.has(place)) missing.push({ message, id: place, origin });
      // Else it was deleted here, and only its place is left.
    }

    const added: Message[] = [];
    for (const { message, id: own, origin } of missing) {
      const parts = await Promise.all(message.parts.map(async (part) => part.type === "image" || part.type === "file" ? { ...part, id: (await nameOf(`${origin.hash} ${part.id}`))! } : part));
      const placed = { ...message, id: own, parentId: message.parentId && places.get(message.parentId)!, parts, origin };
      added.push(placed.role === "assistant" ? { ...placed, run: { ...placed.run, id: own } } : placed);
    }
    const sent = added.map((message) => ({ chat: id, id: message.id, revision: 1, data: encodeMessage(message) }));
    if (sent.some(({ data }) => utf8(data).length > MAX_RECORD - AROUND)) return "tooLarge";
    for (const [at, record] of sent.entries()) {
      for (const part of added[at]!.parts) if (part.type === "image") await storage.writeBlob(id, part.id, part.dataUrl);
      await storage.write(record).catch((error) => {
        // Another device takes over the same chats.
        if (!(error instanceof RevisionConflict)) throw error;
      });
    }

    if (!here) {
      const { messages: _, ...about } = old;
      const chosen = Object.fromEntries(Object.entries(old.chosen).flatMap(([parent, child]) => places.has(child) && (!parent || places.has(parent)) ? [[parent && places.get(parent)!, places.get(child)!]] : []));
      const chat: Conversation = { ...about, id, chosen, project, messages: [] };
      if (await records.addHead(chat)) list([{ ...chat, body: "absent" }]);
    } else if (added.length) {
      // What shows stays in view: what came from the old app is found below it, or as another version.
      const shown = find(id) && !find(id)!.body ? activePath(find(id)!) : activePath({ ...here, messages: [...there.values()].sort((a, b) => a.createdAt - b.createdAt) });
      change(id, (current) => ({
        ...current, updatedAt: Math.max(current.updatedAt, old.updatedAt), names: { ...old.names, ...current.names },
        chosen: { ...Object.fromEntries(shown.map((message) => [message.parentId ?? "", message.id])), ...current.chosen },
      }));
      await records.catchUp(id);
      save(id);
    }
    return await agrees(id, old, sent, added) ? { added: added.length, isNew: !here } : "differs";
  };

  /** Whether the service has every message of the old chat, and those that were sent just as they were. */
  const agrees = async (id: string, old: OldChat, sent: readonly { id: string; data: string }[], added: readonly Message[]) => {
    const now = new Map((await (storage.stored ? storage.stored(id) : storage.records([id]))).map((record) => [record.id, record.data]));
    if (!now.has(id) || sent.some((record) => now.get(record.id) !== record.data)) return false;
    const origins = new Set([...now].flatMap(([record, data]) => record === id ? [] : decodeMessage(data).origin?.id ?? []));
    for (const { origin } of old.messages) if (!origins.has(origin.id) && !now.has(await storage.idFor(origin.id, id))) return false;
    for (const { parts } of added) for (const part of parts) {
      if (part.type === "image" && await (storage.storedBlob ?? storage.readBlob)(id, part.id) !== part.dataUrl) return false;
    }
    return true;
  };

  /** Each chat of the package, by its id there. `projectOf` tells the project of a folder here. */
  return async (ids: readonly { id: string; title: string }[], read: (id: string) => Promise<OldChat>, projectOf: (folder: string) => string | undefined, signal: AbortSignal, onProgress: (done: number) => void): Promise<Moved> => {
    const moved: Moved = { added: 0, grown: 0, same: 0, messages: 0, leftOut: [], whole: false };
    const waiting = [...ids];
    let done = 0;
    const lane = async () => {
      for (let next; !moved.stopped && !signal.aborted && (next = waiting.shift());) {
        const { id, title } = next;
        try {
          const old = await read(id);
          const result = await moveChat(old, old.project && projectOf(old.project));
          if (typeof result === "string") moved.leftOut.push({ title, why: result });
          else {
            moved.messages += result.added;
            if (result.isNew) moved.added += 1;
            else if (result.added) moved.grown += 1;
            else moved.same += 1;
          }
        } catch (error) {
          if (error instanceof ChatError && (error.kind === "tooLarge" || error.kind === "invalidRequest")) moved.leftOut.push({ title, why: error.kind === "tooLarge" ? "tooLarge" : "refused" });
          else if (error instanceof ChatError) {
            // The same would come of all others. This one goes on with the next try.
            moved.stopped ??= error;
            return;
          } else moved.leftOut.push({ title, why: "unread" });
        }
        onProgress(done += 1);
      }
    };
    await Promise.all(Array.from({ length: LANES }, lane));
    moved.whole = !moved.stopped && !signal.aborted && done === ids.length;
    return moved;
  };
}
