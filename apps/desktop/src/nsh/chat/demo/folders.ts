// A local-only set of documents for previews and scripted runs. No system picker.
import type { NativeFolders } from "../engine/folder-read";
import type { FolderResult } from "../engine/types";
import { fromUtf8, toHex, utf8 } from "../service/bytes";

export function sampleFolders(files: Record<string, Uint8Array> = {
  "agenda.md": utf8("Thursday, 10 am — workshop"),
  "schedule.csv": utf8("room,seats\nStudio,12"),
}): NativeFolders {
  const picked = { id: "workshop", name: "Workshop", path: "/Samples/Workshop" };
  const attached = new Set<string>();
  let trusted = false;
  let scope = "read";
  let lastManual = false;
  const modes = new Map<string, boolean>();
  const created = new Map<string, { chat: string; path: string; before?: string; result: FolderResult }>();
  const runs = new Map<string, { chat: string; create: boolean; edit: boolean; moving: boolean; grants: string[]; token: string; versions: Record<string, string>; results: Record<string, FolderResult> }>();
  return {
    choose: async () => JSON.stringify(picked),
    async control(_account, request) {
      const { action, chats, chat, run, step, result, search, version, create, edit, moving, expected, input, manual } = JSON.parse(request);
      switch (action) {
        case "clear": modes.clear(); created.clear(); lastManual = false; runs.clear(); attached.clear(); trusted = false; break;
        case "folders": return JSON.stringify(trusted ? [{ ...picked, scope, available: true, chats: [...attached] }] : []);
        case "upgrade": scope = JSON.parse(request).scope; break;
        case "allow": scope = JSON.parse(request).scope ?? "read"; trusted = true; attached.add(chat); break;
        case "add": trusted = true; attached.add(chat); break;
        case "gone":
        case "remove": {
          const removed = new Set<string>(action === "gone" ? chats : chat ? [chat] : attached);
          for (const id of removed) {
            attached.delete(id);
            if (action === "gone") modes.delete(id);
          }
          if (action === "remove" && !chat) trusted = false;
          for (const [id, session] of runs) if (removed.has(session.chat)) runs.delete(id);
          for (const [id, receipt] of created) if (removed.has(receipt.chat)) created.delete(id);
          break;
        }
        case "mode":
          if (typeof manual === "boolean") lastManual = manual;
          if (!modes.has(chat) || manual !== undefined) modes.set(chat, lastManual);
          return JSON.stringify(modes.get(chat));
        case "outcome": return JSON.stringify(created.get(step)?.result ?? null);
        case "recovery": return JSON.stringify({ rewinds: {}, review: {} });
        case "preview": return "[]";
        case "move": {
          const session = runs.get(run);
          if (!session?.moving) throw new Error("Closed");
          if (!expected) return JSON.stringify({ expected: step });
          for (const { from, to } of input.moves) {
            if (!Object.hasOwn(files, from) || Object.hasOwn(files, to)) return JSON.stringify({ step, error: "refused", text: "Check the folder." });
            files[to] = files[from];
            delete files[from];
          }
          const result = { step, text: "Moved." };
          created.set(step, { chat: session.chat, path: "", result });
          return JSON.stringify(result);
        }
        case "edit": {
          const session = runs.get(run);
          const bytes = files[input.path];
          if (!session?.edit || !bytes) throw new Error("Closed");
          const digest = toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.slice())));
          const text = fromUtf8(bytes);
          if (session.versions[input.folder + "/" + input.path] !== digest || text.split(input.before).length !== 2) {
            return JSON.stringify({ step, error: "refused", text: "Read again." });
          }
          files[input.path] = utf8(text.replace(input.before, () => input.after));
          const result = { step, text: "Changed." };
          created.set(step, { chat: session.chat, path: input.path, result, before: text });
          return JSON.stringify(result);
        }
        case "create": {
          const session = runs.get(run);
          if (!session?.create) throw new Error("Closed");
          const prior = created.get(step);
          if (prior) return JSON.stringify(prior.result);
          if (Object.hasOwn(files, input.path)) return JSON.stringify({ step, text: "Name already in use. Choose another name.", error: "refused" });
          files[input.path] = utf8(input.content ?? input.rows.map((row: string[]) => row.join(",")).join("\n"));
          const saved = { step, text: "Created." };
          created.set(step, { chat: session.chat, path: input.path, result: saved });
          return JSON.stringify(saved);
        }
        case "begin":
          if (!attached.has(chat)) return "null";
          if (!runs.has(run)) runs.set(run, { chat, create, edit, moving, grants: [picked.id], token: "d".repeat(64), results: {}, versions: {} });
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
      const { path, step, context } = JSON.parse(request);
      if (context) {
        const before = step === "sample-edited" ? "Thursday, 10 am — workshop" : created.get(step)?.before;
        if (before === undefined) throw new Error("Missing");
        return utf8(before);
      }
      if (step === "sample-edited") return utf8("Thursday, 11 am — workshop");
      if (step === "sample-created") return utf8("Workshop starts Thursday at 10 am.");
      const bytes = files[created.get(step)?.path ?? path];
      if (!bytes) throw new Error("Missing");
      return bytes.slice();
    },
  };
}
