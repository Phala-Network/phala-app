// Only the native picker creates a permission. Neither events nor model arguments can
// choose a root or an operation of the permissions API.
import { signal } from "nsh";
import { choose as ask } from "../../ui/alert";
import { t } from "../i18n";
import { readSource } from "../attachments";
import { fit } from "../documents/document";
import type { ReadPdf } from "../documents/document";
import { ChatError, type ChatTransport, type FolderStep, type FolderResult, type Turn } from "./types";

export interface NativeFolders {
  choose(account: string): Promise<string>;
  control(account: string, request: string): Promise<string>;
  read(account: string, request: string): Promise<Uint8Array>;
}

interface Chosen { id: string; name: string; path: string }
interface Trusted extends Chosen { chats: string[] }
interface List { paths: string[]; truncated: boolean }
interface Session { token: string; results: Record<string, FolderResult> }

const permission = async ({ name, path }: Chosen) => await ask({
  title: t("folder.allowTitle", { name }), description: path, note: t("folder.notice"),
  answers: [{ id: "allow", label: t("folder.allow") }], cancel: t("common.cancel"),
}) === "allow";
const unavailable = () => new ChatError("folderUnavailable", "The folder is unavailable.");
const batch = "folder-read";
const cap = 32 * 1024;
const limited = (text: string, more = false) => {
  const result = fit({ unit: "percent", pieces: [text], of: 1 }, cap - 64);
  return result.text + (more || result.extent ? "\n[Partial result]" : "");
};

export function createFolders(account: string, host: NativeFolders, transport: ChatTransport, enabled: (model?: string) => boolean, readPdf?: ReadPdf, connected?: () => Promise<void>) {
  const trusted = signal<readonly Trusted[]>([]);
  const control = async <T>(action: string, args: object = {}): Promise<T> => JSON.parse(await host.control(account, JSON.stringify({ action, ...args })));
  const refresh = async () => trusted.set(await control<Trusted[]>("folders"));
  const selected = (chat: string) => trusted().filter((g) => g.chats.includes(chat));
  const change = async (action: string, id: string, chat?: string) => {
    await control(action, { id, chat });
    await refresh();
  };
  const add = async (chat: string, id: string) => {
    if (!enabled()) throw unavailable();
    await change("add", id, chat);
  };
  const choose = async (chat: string, allow: (picked: Chosen) => Promise<boolean> = permission) => {
    if (!enabled()) throw unavailable();
    const picked: Chosen | null = JSON.parse(await host.choose(account));
    if (!picked) return;
    try {
      await refresh();
      const known = trusted().find((g) => g.path === picked.path);
      if (known) return await add(chat, known.id);
      if (await allow(picked) && enabled()) await change("allow", picked.id, chat);
    } finally {
      await control("dismiss", { id: picked.id });
    }
  };

  const prepare = async (chat: string, turn: Turn, temporary = false): Promise<Turn["folder"]> => {
    try {
      const attached = selected(chat).length > 0;
      await refresh();
      if (!selected(chat).length && !attached && !turn.folder) return undefined;
      if (temporary) throw unavailable();
      if (!enabled(turn.model)) await connected?.();
      if (!enabled(turn.model) || !transport.folder || turn.plan || turn.research) throw unavailable();
      const start = await control<{ token: string; names: string[] } | null>("begin", { chat, run: turn.id });
      if (!start || (turn.folder && turn.folder.token !== start.token)) throw unavailable();
      return { names: start.names, token: start.token, batches: [batch] };
    } catch {
      throw unavailable();
    }
  };

  const perform = async (run: string, pending: FolderStep, until: number, signal: AbortSignal): Promise<FolderResult> => {
    const { step, name, input } = pending;
    const { folder, path, by, query } = input;
    const invalid: FolderResult = { step, text: "Invalid folder request.", error: "invalid" };
    if (!Number.isInteger(folder) || typeof path !== "string") return invalid;
    const check = () => {
      signal.throwIfAborted();
      if (Date.now() >= until || !enabled()) throw unavailable();
    };
    let budget = 32 * 1024 * 1024;
    const read = async (path: string) => {
      check();
      const bytes = await host.read(account, JSON.stringify({ run, folder, path, until }));
      budget -= bytes.length;
      check();
      const file = await readSource({ name: path, type: "", size: bytes.length, read: async () => bytes }, { room: name === "folder_search" ? 1024 * 1024 : cap, signal, readPdf });
      if (typeof file === "string" || file.type !== "file") throw unavailable();
      return { text: file.text, partial: Boolean(file.extent && file.extent.read < file.extent.of) };
    };
    check();
    if (name === "folder_read") {
      const file = await read(path);
      return { step, text: limited(file.text, file.partial) };
    }
    if (name !== "folder_list" && name !== "folder_search") return invalid;
    const search = name === "folder_search";
    if (search && (typeof query !== "string" || !query.trim() || query.length > 256 || (by !== "name" && by !== "text"))) return invalid;
    const listed = await control<List>("list", { run, folder, path, until, search: search ? by === "name" ? query : "" : undefined });
    if (!search || by !== "text" || typeof query !== "string") return { step, text: limited(listed.paths.join("\n"), listed.truncated) };
    const matches: string[] = [];
    let partial = listed.truncated;
    for (const candidate of listed.paths) {
      check();
      if (budget <= 0) { partial = true; break; }
      try {
        const file = await read(candidate);
        partial ||= file.partial;
        if (file.text.toLowerCase().includes(query.toLowerCase())) matches.push(candidate);
      } catch {
        check();
        partial = true;
      }
    }
    return { step, text: limited(matches.join("\n"), partial) };
  };

  /** Called on a hint and when a stream resumes with an unfinished step. The sealed
   * journal wins if the result was lost on its way back or another window got there first. */
  const answer = async (chat: string, run: string, signal: AbortSignal) => {
    // On restart the saved reply can arrive before the service's features.
    if (!enabled() && !signal.aborted) await connected?.();
    if (!enabled() || !transport.folder || signal.aborted) return;
    const session = await control<Session | null>("resume", { chat, run });
    if (!session) return;
    const exchange = transport.folder;
    const sent = Date.now();
    const { pending } = await exchange(run, session.token, signal);
    if (!pending || !Number.isInteger(pending.remaining_ms) || pending.remaining_ms < 1 || pending.remaining_ms > 120_000
      || typeof pending.step !== "string" || !/^[0-9a-f-]{36}$/.test(pending.step) || !pending.input) return;
    const until = sent + pending.remaining_ms;
    if (signal.aborted || Date.now() >= until) return;
    const saved = session.results[pending.step];
    const result = saved ?? await perform(run, pending, until, signal).catch((): FolderResult => ({
      step: pending.step, text: "Could not read this document or folder.", error: "refused",
    }));
    signal.throwIfAborted();
    if (Date.now() >= until || !enabled()) return;
    const noted = saved ?? await control<FolderResult>("remember", { run, step: pending.step, result });
    signal.throwIfAborted();
    await exchange(run, session.token, signal, noted);
  };

  return {
    trusted, selected, refresh, enabled, choose, add, remove: (chat: string, id: string) => change("remove", id, chat),
    forget: (id: string) => change("remove", id), prepare, answer,
    finish: (run: string) => control("finish", { run }),
  };
}

export type Folders = ReturnType<typeof createFolders>;
