import { createFolderChoice } from "../folder-choice";
import { createFolders, type NativeFolders } from "../engine/folder-read";
import type { ChatTransport } from "../engine/types";
import { fromUtf8, readAll } from "../service/bytes";
import type { Ask } from "../service/service";
import type { SealedReply } from "../service/channel";

export const folderEngine = createFolders;
export const folderChoice = createFolderChoice;

export function nativeFolders(host: object): NativeFolders | undefined {
  const native = "ChatFolders" in host ? host.ChatFolders : undefined;
  if (!native || typeof native !== "object" || !("choose" in native) || !("control" in native) || !("read" in native)) return;
  const { choose, control, read } = native;
  if (typeof choose !== "function" || typeof control !== "function" || typeof read !== "function") return;
  return { choose: (account) => choose(account), control: (account, request) => control(account, request), read: (account, request) => read(account, request) };
}

export function folderTransport(askRun: (id: string, ask: Omit<Ask, "path" | "secret">, path: string) => Promise<SealedReply>): ChatTransport["folder"] {
  return async (id, token, signal, result) => {
    const reply = await askRun(id, { method: "POST", body: { token, result }, signal }, "/folder");
    return JSON.parse(fromUtf8(await readAll(reply.body)));
  };
}
