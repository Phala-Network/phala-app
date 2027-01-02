// Which folders a question may read. A saved chat has its own on this device, and a
// chat not begun has them with its draft. What stood there at Send is what goes.
import { signal } from "nsh";
import type { Folders } from "./engine/folder-read";

/** `offered`: whether this model can read folders now, once the service has said it. */
export function createFolderChoice(folders: Folders, offered: (model?: string) => boolean | undefined) {
  /** Whether the permissions of this device were read. */
  const read = signal<"yes" | "failed" | undefined>(undefined);
  const refresh = () => folders.refresh().then(() => read.set("yes"), (error) => { if (!read()) read.set("failed"); throw error; });
  const attached = (chat: string) => folders.selected(chat).map(({ id }) => id);
  return {
    refresh, attached,
    /** Until then nobody can say what a question would read. */
    known: () => read() !== undefined,
    /** Without those whose permission was removed since. */
    still: (ids: readonly string[]) => read() === "yes" && !folders.blocked() ? ids.filter((id) => folders.trusted().some((folder) => folder.id === id)) : ids,
    /** Whether a question can have exactly these, of those chosen in its chat now. Unset while that is not known. */
    given(wanted: readonly string[], chosen: readonly string[], model?: string): boolean | undefined {
      if (!wanted.length) return true;
      if (!read()) return undefined;
      const isThere = (id: string) => chosen.includes(id) && folders.trusted().some((folder) => folder.id === id && folder.available);
      return read() === "yes" && !folders.blocked() && wanted.every(isThere) && offered(model);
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
