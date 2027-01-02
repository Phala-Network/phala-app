// A device that takes over a package of made-up old chats, for the tests.
import { openZip } from "../documents/zip";
import { createChatEngine } from "./engine";
import { idleService } from "./fake-service";
import { type OldOptions, readOldPackage } from "./import-redpill";
import type { Moved } from "./move";
import { type OldData, packageOf, required } from "./old-chats-fixture";
import { type ChatStorage, memoryValues } from "./storage";
import { activePath, textOf } from "./tree";
import type { Conversation } from "./types";

export const OPTIONS: OldOptions = { now: 1_800_000_000_000, missing: (name) => `[${name ?? "image"}]`, lostBefore: "[lost]" };

/** What the package has, or throws what is wrong with it. */
export async function readPackage(data: OldData, more: Partial<OldOptions> = {}, change = (file: Uint8Array) => file) {
  const old = await readOldPackage(openZip(change(await packageOf(data)), 1e9), { ...OPTIONS, ...more });
  if (!old || old === "newer") throw new Error(String(old));
  return { ...old, read: async (id: string) => required(old.chats.find((one) => one.id === id)) };
}

export async function device(storage: ChatStorage) {
  const engine = createChatEngine({ transport: idleService(), storage, account: "account", device: memoryValues(), onChange: () => {}, retryDelay: () => 1 });
  await Promise.all([engine.verify(), engine.load()]);
  const chats = () => engine.state().conversations.filter(({ title }) => title);
  return {
    engine, chats,
    move: async (data: OldData, stop = new AbortController(), onProgress = (_done: number) => {}, allowed = new Set<string>()): Promise<Moved> => {
      const old = await readPackage(data);
      return engine.moveChats(old, allowed, stop.signal, onProgress);
    },
    /** Reads a chat whole: that of this title, or the only one. */
    open: async (title?: string) => {
      const { id } = required(chats().find((chat) => title === undefined || chat.title === title));
      await engine.readAll([id]);
      return required(chats().find((chat) => chat.id === id));
    },
    titles: () => chats().map(({ title }) => title).sort(),
  };
}

export const shownIn = (chat: Conversation) => activePath(chat).map(textOf);
/** Every line of the chat from the first message to one that nothing follows, in the order of the versions, as texts. */
export function linesOf({ messages }: Conversation): string[] {
  const at = (parentId: string | null): string[] => messages.filter((message) => message.parentId === parentId && !(message.erased && !messages.some((one) => one.parentId === message.id)))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .flatMap((message) => { const after = at(message.id); const own = message.erased ? "(deleted)" : textOf(message); return after.length ? after.map((line) => `${own} > ${line}`) : own; });
  return at(null);
}
