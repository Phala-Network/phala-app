// Which folders a question may read. A saved chat has its own on this device, and a
// chat not begun has them with its draft. What stood there at Send is what goes.
import { effect, signal } from "nsh";
import { FOLDERS } from "./engine/engine";
import type { Folders } from "./engine/folder-read";
import type { KeyValues } from "./engine/storage";

/** `device`: where it notes which chats have folders, as others are not held up while the permissions cannot be read. `offered`: whether this model can read folders now, once the service has said it. */
export function createFolderChoice(folders: Folders, account: string, device: KeyValues, offered: (model?: string) => boolean | undefined) {
  /** Whether the permissions of this device were read, once it was tried. */
  const read = signal<boolean | undefined>(undefined);
  const refresh = () => folders.refresh().then(() => read.set(true), (error) => { if (!read()) read.set(false); throw error; });
  const at = FOLDERS + account;
  /** The chats that had folders when they were read last. Nothing is known before the note is read. */
  const noted = signal<readonly string[] | undefined>(undefined);
  void device.getItem(at).then((value) => noted.set(value?.split(" ") ?? []), () => {});
  effect(() => {
    const before = noted();
    if (!before || !read() || folders.blocked()) return;
    const now = [...new Set(folders.trusted().flatMap(({ chats }) => chats))].sort();
    if (now.join() === before.join()) return;
    noted.set(now);
    void (now.length ? device.setItem(at, now.join(" ")) : device.removeItem(at)).catch(() => {});
  });
  const attached = (chat: string) => folders.selected(chat).map(({ id }) => id);
  return {
    refresh, attached,
    /** Whether it can be said what a question reads for which these were chosen. Unset before the permissions were looked for. */
    known: (chat: string, chosen: readonly string[]): boolean | undefined => read() || (!chosen.length && noted() && !noted()!.includes(chat)) || (read() === undefined ? undefined : false),
    /** Without those whose permission was removed since. */
    still: (ids: readonly string[]) => read() && !folders.blocked() ? ids.filter((id) => folders.trusted().some((folder) => folder.id === id)) : ids,
    /** Whether a question can have exactly these, of those chosen in its chat now. Unset while that is not known. */
    given(wanted: readonly string[], chosen: readonly string[], model?: string): boolean | undefined {
      if (!wanted.length) return true;
      if (!read()) return read();
      const isThere = (id: string) => chosen.includes(id) && folders.trusted().some((folder) => folder.id === id && folder.available);
      return !folders.blocked() && wanted.every(isThere) && offered(model);
    },
    /** Gives a chat that begins these and no others. What cannot be given stays off. */
    async attach(chat: string, ids: readonly string[]) {
      const before = attached(chat);
      for (const id of before) if (!ids.includes(id)) await folders.remove(chat, id).catch(() => {});
      for (const id of ids) if (!before.includes(id)) await folders.add(chat, id).catch(() => {});
    },
  };
}

export type FolderChoice = ReturnType<typeof createFolderChoice>;
