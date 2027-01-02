import { createFolderChoice } from "../folder-choice";
import { createFolders, type NativeFolders } from "../engine/folder-read";

export const folderEngine = createFolders;
export const folderChoice = createFolderChoice;

export function nativeFolders(host: object): NativeFolders | undefined {
  const native = "ChatFolders" in host ? host.ChatFolders : undefined;
  if (!native || typeof native !== "object" || !("choose" in native) || !("control" in native) || !("read" in native)) return;
  const { choose, control, read } = native;
  if (typeof choose !== "function" || typeof control !== "function" || typeof read !== "function") return;
  return { choose: (account) => choose(account), control: (account, request) => control(account, request), read: (account, request) => read(account, request) };
}
