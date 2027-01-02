// A local-only set of documents for previews and scripted runs. No system picker.
import type { NativeFolders } from "../engine/folder-read";
import type { FolderResult } from "../engine/types";
import { utf8 } from "../service/bytes";

export function sampleFolders(files: Record<string, Uint8Array> = {
  "agenda.md": utf8("Thursday, 10 am — workshop"),
  "schedule.csv": utf8("room,seats\nStudio,12"),
}): NativeFolders {
  const picked = { id: "workshop", name: "Workshop", path: "/Samples/Workshop" };
  const attached = new Set<string>();
  let trusted = false;
  const runs = new Map<string, { chat: string; token: string; versions: Record<string, string>; results: Record<string, FolderResult> }>();
  return {
    choose: async () => JSON.stringify(picked),
    async control(_account, request) {
      const { action, chat, run, step, result, search, version } = JSON.parse(request);
      switch (action) {
        case "clear": runs.clear(); attached.clear(); trusted = false; break;
        case "folders": return JSON.stringify(trusted ? [{ ...picked, available: true, chats: [...attached] }] : []);
        case "allow":
        case "add": trusted = true; attached.add(chat); break;
        case "remove":
          if (chat) attached.delete(chat);
          else { trusted = false; attached.clear(); }
          runs.clear();
          break;
        case "begin":
          if (!attached.has(chat)) return "null";
          if (!runs.has(run)) runs.set(run, { chat, token: "d".repeat(64), results: {}, versions: {} });
          return JSON.stringify({ token: runs.get(run)?.token, names: [picked.name] });
        case "list": return JSON.stringify({ paths: Object.keys(files).filter((path) => path.includes(search ?? "")), truncated: false });
        case "resume": return JSON.stringify(runs.get(run)?.chat === chat ? runs.get(run) : null);
        case "remember": {
          const session = runs.get(run);
          if (!session) throw new Error("Closed");
          session.results[step] ??= result;
          if (version) session.versions[version[0]] = version[1];
          return JSON.stringify(session.results[step]);
        }
        case "finish": runs.delete(run); break;
      }
      return "null";
    },
    async read(_account, request) {
      const { path } = JSON.parse(request);
      const bytes = files[path];
      if (!bytes) throw new Error("Missing");
      return bytes.slice();
    },
  };
}
