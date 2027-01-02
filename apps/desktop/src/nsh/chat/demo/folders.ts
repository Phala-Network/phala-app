// A local-only set of documents for previews and scripted runs. No system picker.
import type { Approval, Rewound } from "../engine/folder-edit";
import type { NativeFolders } from "../engine/folder-read";
import type { FolderResult } from "../engine/types";
import { fromUtf8, toHex, utf8 } from "../service/bytes";

export function sampleFolders(files: Record<string, Uint8Array> = {
  "agenda.md": utf8("Thursday, 10 am — workshop"),
  "schedule.csv": utf8("room,seats\nStudio,12"),
}, names = ["Workshop"], gone: () => readonly string[] = () => [], blocked?: "noKeyStore" | "lostKey", /** Changes to these cannot be verified. */ unsure: readonly string[] = []): NativeFolders {
  const all = names.map((name) => ({ id: name.toLowerCase(), name, path: `/Samples/${name}`, chats: new Set<string>(), trusted: false, scope: "read" }));
  const find = (id: string) => {
    const folder = all.find((one) => one.id === id);
    if (!folder) throw new Error("Unknown");
    return folder;
  };
  const attached = (chat: string) => all.filter(({ trusted, chats }) => trusted && chats.has(chat));
  const isGone = ({ name }: { name: string }) => gone().includes(name);
  let lastManual = false;
  const modes = new Map<string, boolean>();
  /** What was done, the last one last. `before`: the text that was changed. */
  const created = new Map<string, { chat: string; grant: string; path: string; /** Also once it is not opened any more. */ file: string; at: number; result: FolderResult; run?: string; moved?: { from: string; bytes: Uint8Array }; before?: string; left?: string; undone?: boolean; decided?: boolean }>();
  const rewinds: Record<string, { id: string; phase: string; data: { runs: string[]; approved: Approval }; pristine: boolean; skipped: string[]; paused: string[] }> = {};
  const doneIn = (chat: string, of: readonly string[]) => [...created].filter(([, one]) => one.chat === chat && one.run && of.includes(one.run) && !one.undone && !one.result.error).reverse();
  const textOf = (path: string) => files[path] && fromUtf8(files[path]);
  const runs = new Map<string, { chat: string; create: boolean; edit: boolean; moving: boolean; grants: string[]; token: string; versions: Record<string, string>; results: Record<string, FolderResult> }>();
  return {
    // Each time the next one, as if the user had picked it.
    async choose() {
      const { id, name, path } = all.find(({ trusted }) => !trusted) ?? find(names[0]!.toLowerCase());
      return JSON.stringify({ id, name, path });
    },
    async control(_account, request) {
      const { action, id, chats, chat, run, step, result, search, version, folders, create, edit, moving, expected, input, manual, scope } = JSON.parse(request);
      switch (action) {
        case "clear": modes.clear(); created.clear(); lastManual = false; runs.clear(); for (const one of all) { one.trusted = false; one.chats.clear(); } break;
        case "startOver": blocked = undefined; break;
        case "folders": return blocked ? JSON.stringify({ blocked, attached: false }) : JSON.stringify(all.filter(({ trusted }) => trusted).map((one) => ({ id: one.id, name: one.name, path: one.path, scope: one.scope, chats: [...one.chats], available: !isGone(one) })));
        case "upgrade": find(id).scope = scope; break;
        case "allow":
          find(id).scope = scope ?? "read";
        // falls through
        case "add":
          if (isGone(find(id))) throw new Error("Gone");
          find(id).trusted = true;
          find(id).chats.add(chat);
          break;
        case "gone":
          for (const one of chats) {
            for (const folder of all) folder.chats.delete(one);
            modes.delete(one);
            for (const [key, session] of runs) if (session.chat === one) runs.delete(key);
            for (const [key, receipt] of created) if (receipt.chat === one && (!receipt.result.error || receipt.decided)) created.delete(key);
          }
          break;
        case "remove":
          for (const [key, session] of runs) if (session.grants.includes(id) && (!chat || chat === session.chat)) runs.delete(key);
          // What came of a step can still be told, but its file is not opened any more.
          for (const receipt of created.values()) if (receipt.grant === id && (!chat || chat === receipt.chat)) receipt.path = "";
          if (chat) find(id).chats.delete(chat);
          else { find(id).trusted = false; find(id).chats.clear(); }
          break;
        case "mode":
          if (typeof manual === "boolean") lastManual = manual;
          if (!modes.has(chat) || manual !== undefined) modes.set(chat, lastManual);
          return JSON.stringify(modes.get(chat));
        case "outcome": return JSON.stringify(created.get(step)?.result ?? null);
        case "recovery": {
          const review: Record<string, { run?: string; step: string; path: string; at: number }[]> = {};
          const backups = [];
          for (const [step, one] of created) if (one.before !== undefined && one.result.error && !one.decided) {
            (review[one.chat] ??= []).push({ run: one.run, step, path: one.file, at: one.at });
            backups.push({ grant: one.grant, folder: find(one.grant).path, chat: one.chat, run: one.run, step, path: one.file, at: one.at, waiting: false });
          }
          return JSON.stringify({ rewinds, review, waiting: {}, backups });
        }
        case "dismissBackup": created.get(step)!.decided = true; break;
        case "preview": {
          const found = new Map<string, Rewound & { steps: string[] }>();
          for (const [, { grant, path, before, left, moved, result: { step } }] of doneIn(chat, JSON.parse(request).runs)) {
            const file = found.get(path) ?? { grant, path, steps: [], created: false, kept: moved ? files[path] !== moved.bytes : textOf(path) !== left };
            found.set(path, { ...file, steps: [...file.steps, step], created: file.created || (!moved && before === undefined),
              ...(moved && { restore: moved.from, moves: [[step, path]] }) });
          }
          return JSON.stringify([...found.values()]);
        }
        case "rewind": {
          const { phase, data } = JSON.parse(request);
          if (phase === "prepare") rewinds[chat] = { id, phase, data, pristine: true, skipped: [], paused: [] };
          const record = rewinds[chat];
          if (record?.id !== id) throw new Error("Closed");
          if (phase === "done" || phase === "cancel") delete rewinds[chat];
          if (phase === "draft") record.phase = "draft";
          if (phase === "endHere") { record.skipped.push(...record.paused.splice(0)); record.phase = "chat"; }
          if (phase === "files" && record.phase !== "chat") {
            record.paused = [];
            for (const [, one] of doneIn(chat, record.data.runs)) {
              if (record.skipped.includes(one.path)) continue;
              // Only what was agreed to.
              if (!record.data.approved[one.result.step]?.some(({ grant, path, action }) =>
                grant === one.grant && path === one.path && (action === "trash" || one.moved || one.before !== undefined))) {
                record.skipped.push(one.path);
                continue;
              }
              if (isGone(find(one.grant))) { record.paused.push(one.path); continue; }
              if (one.moved) {
                const { from, bytes } = one.moved;
                if (files[one.path] !== bytes || Object.hasOwn(files, from)) { record.skipped.push(one.path); continue; }
                files[from] = bytes;
              } else if (textOf(one.path) !== one.left) { record.skipped.push(one.path); continue; }
              if (one.before === undefined) delete files[one.path]; else files[one.path] = utf8(one.before);
              one.undone = true;
            }
            record.phase = record.paused.length ? "paused" : "chat";
          }
          return JSON.stringify(rewinds[chat] ?? null);
        }
        case "move": {
          const session = runs.get(run);
          if (!session?.moving) throw new Error("Closed");
          const prior = created.get(step);
          if (prior) return JSON.stringify(prior.result);
          const grant = session.grants[input.folder]!;
          const names = new Set(Object.keys(files));
          for (const { from, to } of input.moves) {
            if (!names.delete(from) || names.has(to)) return JSON.stringify({ step, error: "refused", text: "Check the folder." });
            names.add(to);
          }
          if (!expected) return JSON.stringify({ expected: step });
          const result = { step, text: "Moved." };
          for (const [index, { from, to }] of input.moves.entries()) {
            const bytes = files[from];
            files[to] = bytes;
            delete files[from];
            created.set(index ? step + "/" + index : step, { chat: session.chat, grant, path: to, file: to, moved: { from, bytes }, at: Date.now(), result, run });
          }
          return JSON.stringify(result);
        }
        case "edit": {
          const session = runs.get(run);
          if (!session?.edit) throw new Error("Closed");
          const prior = created.get(step);
          if (prior) return JSON.stringify(prior.result);
          const bytes = files[input.path];
          if (!bytes || isGone(find(session.grants[input.folder]!))) return JSON.stringify({ step, error: "refused", text: "Cannot safely change this file. Check the folder, links and write permissions." });
          const digest = toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.slice())));
          const text = fromUtf8(bytes);
          if (session.versions[input.folder + "/" + input.path] !== digest) return JSON.stringify({ step, error: "refused", text: "File changed or has not been read. Read it again." });
          if (text.split(input.before).length !== 2) return JSON.stringify({ step, error: "refused", text: "Read again and quote exactly one nonempty passage." });
          if (!JSON.parse(request).approved && modes.get(session.chat)) throw new Error("Not allowed");
          const left = text.replace(input.before, () => input.after);
          files[input.path] = utf8(left);
          const result: FolderResult = unsure.includes(input.path) ? { step, error: "refused", text: "Could not verify this change. Backup kept. Check the file." } : { step, text: "Changed." };
          created.set(step, { chat: session.chat, grant: session.grants[input.folder]!, path: input.path, file: input.path, at: Date.now(), result, run, before: text, left });
          return JSON.stringify(result);
        }
        case "create": {
          const session = runs.get(run);
          if (!session?.create) throw new Error("Closed");
          const prior = created.get(step);
          if (prior) return JSON.stringify(prior.result);
          const grant = session.grants[input.folder]!;
          if (isGone(find(grant))) return JSON.stringify({ step, text: "Could not open this folder.", error: "refused" });
          if (Object.hasOwn(files, input.path)) return JSON.stringify({ step, text: "Name already in use. Choose another name.", error: "refused" });
          files[input.path] = utf8(input.content ?? input.rows.map((row: string[]) => row.join(",")).join("\n"));
          const saved = { step, text: "Created." };
          created.set(step, { chat: session.chat, grant, path: input.path, file: input.path, at: Date.now(), result: saved, run, left: textOf(input.path) });
          return JSON.stringify(saved);
        }
        case "begin": {
          if (!attached(chat).length && !folders) return "null";
          const given = (folders as string[] | undefined)?.map((id) => attached(chat).find((one) => one.id === id)) ?? attached(chat);
          if (!given.length || given.some((one) => !one || isGone(one))) throw new Error("Gone");
          if (!runs.has(run)) runs.set(run, { chat, create: Boolean(create), edit: Boolean(edit), moving: Boolean(moving), grants: given.map((one) => one!.id), token: "d".repeat(64), results: {}, versions: {} });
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
      const { path, step, backup, context } = JSON.parse(request);
      const done = created.get(step);
      if (backup || context) {
        if (step === "sample-edited") return utf8("Thursday, 10 am — workshop");
        if (done?.before === undefined) throw new Error("Missing");
        return utf8(done.before);
      }
      if (done && (done.undone || textOf(done.path) !== done.left)) throw new Error("Changed");
      if (step === "sample-edited") return utf8("Thursday, 11 am — workshop");
      if (step === "sample-created") return utf8("Workshop starts Thursday at 10 am.");
      const bytes = files[done?.path ?? path];
      if (!bytes) throw new Error("Missing");
      return bytes.slice();
    },
  };
}
