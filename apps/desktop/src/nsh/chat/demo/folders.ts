// A local-only set of documents for previews and scripted runs. No system picker.
import type { NativeFolders } from "../engine/folder-read";
import type { FolderResult } from "../engine/types";
import { utf8 } from "../service/bytes";

export function sampleFolders(files: Record<string, Uint8Array> = {
  "agenda.md": utf8("Thursday, 10 am — workshop"),
  "schedule.csv": utf8("room,seats\nStudio,12"),
}, names = ["Workshop"], gone: () => readonly string[] = () => [], blocked?: "noKeyStore" | "lostKey"): NativeFolders {
  const all = names.map((name) => ({ id: name.toLowerCase(), name, path: `/Samples/${name}`, chats: new Set<string>(), trusted: false }));
  const find = (id: string) => {
    const folder = all.find((one) => one.id === id);
    if (!folder) throw new Error("Unknown");
    return folder;
  };
  const attached = (chat: string) => all.filter(({ trusted, chats }) => trusted && chats.has(chat));
  const isGone = ({ name }: { name: string }) => gone().includes(name);
  const runs = new Map<string, { chat: string; token: string; versions: Record<string, string>; results: Record<string, FolderResult> }>();
  return {
    // Each time the next one, as if the user had picked it.
    async choose() {
      const { id, name, path } = all.find(({ trusted }) => !trusted) ?? find(names[0]!.toLowerCase());
      return JSON.stringify({ id, name, path });
    },
    async control(_account, request) {
      const { action, id, chat, run, step, result, search, version, folders } = JSON.parse(request);
      switch (action) {
        case "clear": runs.clear(); for (const one of all) { one.trusted = false; one.chats.clear(); } break;
        case "startOver": blocked = undefined; break;
        case "folders": return blocked ? JSON.stringify({ blocked, attached: false }) : JSON.stringify(all.filter(({ trusted }) => trusted).map((one) => ({ id: one.id, name: one.name, path: one.path, chats: [...one.chats], available: !isGone(one) })));
        case "allow":
        case "add":
          if (isGone(find(id))) throw new Error("Gone");
          find(id).trusted = true;
          find(id).chats.add(chat);
          break;
        case "remove":
          if (chat) find(id).chats.delete(chat);
          else { find(id).trusted = false; find(id).chats.clear(); }
          runs.clear();
          break;
        case "begin": {
          if (!attached(chat).length && !folders) return "null";
          const given = (folders as string[] | undefined)?.map((id) => attached(chat).find((one) => one.id === id)) ?? attached(chat);
          if (!given.length || given.some((one) => !one || isGone(one))) throw new Error("Gone");
          if (!runs.has(run)) runs.set(run, { chat, token: "d".repeat(64), results: {}, versions: {} });
          return JSON.stringify({ token: runs.get(run)?.token, names: given.map((one) => one!.name) });
        }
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
