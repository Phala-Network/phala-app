// Only the native picker creates a permission. Neither events nor model arguments can
// choose a root or an operation of the permissions API.
import type { Writer } from "./folder-create";
import { signal } from "nsh";
import { choose as ask } from "../../ui/alert";
import { t } from "../i18n";
import { ChangedDocument, documentCache, range, textSearch } from "./folder-text";
import { fit } from "../documents/document";
import type { ReadPdf } from "../documents/document";
import { type AssistantMessage, ChatError, type ChatTransport, type MessagePart, type FolderStep, type FolderResult, type Turn } from "./types";

export type FolderCleanup = Set<(chats: readonly string[]) => Promise<void>>;

export interface NativeFolders {
  choose(account: string): Promise<string>;
  control(account: string, request: string): Promise<string>;
  read(account: string, request: string): Promise<Uint8Array>;
}

export interface Chosen { scope: "read" | "create" | "change" | "move"; id: string; name: string; path: string }
export interface Trusted extends Chosen {
  chats: string[];
  /** False once it was moved, renamed or deleted. */
  available: boolean;
}
type Blocked = "noKeyStore" | "lostKey";
interface List { paths: string[]; truncated: boolean; omitted?: number }
type LocalResult = FolderResult & { version?: [string, string] };
interface Session { moving?: boolean; edit?: boolean; create?: boolean; token: string; expires?: number; grants?: string[]; results: Record<string, FolderResult>; versions?: Record<string, string> }

/** What a folder is allowed for: also what it stays allowed for, whatever the service offers later. */
const NOTICE = { read: "folder.notice", create: "folder.noticeWrite", change: "folder.noticeEdit", move: "folder.noticeMove" } as const;
const permission = async ({ name, path, scope }: Chosen) => await ask({
  title: t("folder.allowTitle", { name }), description: path, note: t(NOTICE[scope]),
  answers: [{ id: "allow", label: t("folder.allow") }], cancel: t("common.cancel"),
}) === "allow";
const WRITES: readonly string[] = ["folder_create", "folder_edit", "folder_move"];
const unavailable = () => new ChatError("folderUnavailable", "The folder is unavailable.");
const batch = "folder-read";
const REMOVED = "Folder access was removed. Do not retry.";
/** In one chat, as the native part keeps it. */
const MAX_FOLDERS = 8;
const cap = 32 * 1024;
const limited = (text: string, more = false) => {
  const result = fit({ unit: "percent", pieces: [text], of: 1 }, cap - 64);
  return result.text + (more || result.extent ? "\n[Partial result]" : "");
};

export function createFolders(account: string, host: NativeFolders, transport: ChatTransport, enabled: (model?: string) => boolean, readPdf?: ReadPdf, connected?: () => Promise<void>, lifetime?: AbortSignal, writing?: Writer, cleanup?: FolderCleanup) {
  const documents = documentCache(readPdf);
  const blocked = signal<Blocked | undefined>(undefined);
  const trusted = signal<readonly Trusted[]>([]);
  const active = new Map<string, { stop: AbortController; timer?: ReturnType<typeof setTimeout>; grants?: string[]; chat: string }>();
  /** The keys of the runs that go on here. They still reach the service once a folder was taken off, and open nothing. */
  const keys = new Map<string, { chat: string; key: string }>();
  /** The runs that a folder was taken off while a step was under way. */
  const cut = signal<readonly string[]>([]);
  const clear = (run?: string, id?: string, chat?: string) => {
    for (const [key, item] of active) {
      if (run && key !== run || chat && chat !== item.chat || id && item.grants && !item.grants.includes(id)) continue;
      item.stop.abort();
      clearTimeout(item.timer);
      active.delete(key);
      documents.clear(key);
    }
  };
  lifetime?.addEventListener("abort", () => { clear(); trusted.set([]); });
  const control = async <T>(action: string, args: object = {}): Promise<T> => JSON.parse(await host.control(account, JSON.stringify({ action, ...args })));
  const list = async (chat?: string) => {
    const reply = await control<Trusted[] | { blocked: Blocked; attached: boolean }>("folders", { chat });
    lifetime?.throwIfAborted();
    if (!Array.isArray(reply)) {
      blocked.set(reply.blocked);
      clear();
      return reply.attached;
    }
    blocked.set(undefined);
    if (!chat) trusted.set(reply);
    return reply.some((g) => chat && g.chats.includes(chat));
  };
  const refresh = async () => {
    await list();
    if (!blocked()) await writing?.editor?.retry();
  };
  cleanup?.add(async (chats) => {
    for (const chat of chats) clear(undefined, undefined, chat);
    await control("gone", { chats });
    await writing?.editor?.retry(true);
    trusted.update((all) => all.map((folder) => ({ ...folder, chats: folder.chats.filter((chat) => !chats.includes(chat)) })));
  });
  const startOver = async () => {
    if (blocked() !== "lostKey") return;
    await control("startOver");
    clear();
    trusted.set([]);
    await refresh();
  };
  const selected = (chat: string) => trusted().filter((g) => g.chats.includes(chat));
  const change = async (action: string, id: string, chat?: string, scope?: Chosen["scope"]) => {
    if (action === "remove") {
      const before = [...active.keys()];
      clear(undefined, id, chat);
      cut.update((all) => [...all, ...before.filter((run) => !active.has(run))]);
    }
    await control(action, { id, chat, scope });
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
      const known = trusted().find((g) => g.path === picked.path && g.available);
      if (known) return await add(chat, known.id);
      const scope = writing?.enabled() && writing.editor?.enabled() && writing.mover?.enabled() ? "move"
        : !writing?.enabled() ? "read" : writing.editor?.enabled() ? "change" : "create";
      if (await allow({ ...picked, scope }) && enabled() && !lifetime?.aborted) {
        for (const stale of trusted()) if (stale.path === picked.path) clear(undefined, stale.id);
        await change("allow", picked.id, chat, scope);
      }
    } finally {
      await control("dismiss", { id: picked.id });
    }
  };

  /** `wanted`: what stood under the question when it was sent. Its run gets exactly these, or does not begin. */
  const prepare = async (chat: string, turn: Turn, temporary = false, wanted?: readonly string[]): Promise<Turn["folder"]> => {
    try {
      const attached = selected(chat).length > 0;
      // Whoever says that there are none knows it.
      const has = await list(chat).catch((error) => { if (wanted && !wanted.length) return false; throw error; }) || attached;
      // While the permissions cannot be read nobody knows what the chat had.
      if (!wanted?.length && !turn.folder && (wanted && !blocked() || !has)) return undefined;
      if (blocked()) throw unavailable();
      if (temporary) throw unavailable();
      if (!enabled(turn.model)) await connected?.();
      if (!enabled(turn.model) || !transport.folder || turn.plan || turn.research) throw unavailable();
      const create = Boolean(writing?.enabled());
      if (create && writing) await writing.setMode(chat);
      const batches = create ? [batch, "folder-create"] : [batch];
      const edit = Boolean(create && writing?.editor?.enabled());
      if (edit) batches.push("folder-edit");
      const moving = Boolean(edit && writing?.mover?.enabled());
      if (moving) batches.push("folder-move");
      if (turn.folder && turn.folder.batches.join() !== batches.join()) throw unavailable();
      const start = await control<{ token: string; names: string[] } | null>("begin", { chat, run: turn.id, folders: wanted, create, edit, moving });
      if (!start || (turn.folder && turn.folder.token !== start.token)) throw unavailable();
      keys.set(turn.id, { chat, key: start.token });
      return { names: start.names, token: start.token, batches };
    } catch {
      if (blocked() === "lostKey") throw new ChatError("folderKeyLost", "The folder key is missing.");
      if (blocked()) throw new ChatError("folderNoKeyStore", "The folder key store is unavailable.");
      throw unavailable();
    }
  };

  const perform = async (run: string, pending: FolderStep, until: number, signal: AbortSignal, versions: Record<string, string>): Promise<LocalResult> => {
    const { step, name, input } = pending;
    const { folder, path, by, query, offset = 0 } = input;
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
      const key = folder + "/" + path;
      return documents.get(run, key, path, bytes, signal, versions[key], check);
    };
    check();
    if (name === "folder_read") {
      const file = await read(path);
      const key = folder + "/" + path;
      const previous = versions[key];
      const changed = previous !== undefined && previous !== file.digest;
      const text = range(file, input, changed);
      if (!text) return changed ? { step, text: "File changed. Read again from the start.", error: "invalid" } : invalid;
      return { step, text, version: [key, file.digest] };
    }
    if (name !== "folder_list" && name !== "folder_search") return invalid;
    const search = name === "folder_search";
    if (search && (typeof query !== "string" || !query.trim() || query.length > 256 || (by !== "name" && by !== "text"))) return invalid;
    const listed = await control<List>("list", { run, folder, path, until, search: search ? by === "name" ? query : "" : undefined });
    if (!search || by !== "text" || typeof query !== "string") {
      const note = listed.omitted ? `[Names omitted: ${listed.omitted}]\n` : "";
      return { step, text: limited(note + listed.paths.join("\n"), listed.truncated) };
    }
    if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) return invalid;
    const matches = textSearch(query, offset);
    let partial = listed.truncated;
    for (const candidate of listed.paths) {
      check();
      if (budget <= 0) { partial = true; break; }
      try {
        const file = await read(candidate);
        if (!await matches.add(candidate, file, check)) break;
      } catch {
        check();
        partial = true;
      }
    }
    return { step, text: matches.result(partial) };
  };

  /** Nobody is to wait for a step whose folder was taken off: the service is told at once. */
  const refuse = async (chat: string, run: string, signal: AbortSignal) => {
    const known = keys.get(run);
    if (known?.chat !== chat || !transport.folder || lifetime?.aborted || signal.aborted) return;
    const { pending } = await transport.folder(run, known.key, signal);
    if (!pending) return;
    // Its file may have been made just before.
    const made = WRITES.includes(pending.name) && await writing?.outcome(chat, run, pending.step);
    await transport.folder(run, known.key, signal, made || { step: pending.step, text: REMOVED, error: "refused" });
  };

  const answer = async (chat: string, run: string, signal: AbortSignal) => {
    try {
      if (await settle(chat, run, signal)) return;
    } catch (error) {
      if (!cut().includes(run)) throw error;
    }
    await refuse(chat, run, signal);
  };

  /** False where the run has no folder here any more. Called on a hint and when a stream resumes with an unfinished step. The sealed
   * journal wins if the result was lost on its way back or another window got there first. */
  const settle = async (chat: string, run: string, signal: AbortSignal): Promise<boolean> => {
    // On restart the saved reply can arrive before the service's features.
    if (!enabled() && !signal.aborted) await connected?.();
    if (!enabled() || !transport.folder || signal.aborted) return true;
    const session = await control<Session | null>("resume", { chat, run });
    if (lifetime?.aborted || signal.aborted) return true;
    if (!session) return false;
    keys.set(run, { chat, key: session.token });
    let item = active.get(run);
    if (!item) {
      const remaining = session.expires === undefined ? undefined : session.expires - Date.now();
      if (remaining !== undefined && remaining <= 0) return true;
      item = { chat, grants: session.grants, stop: new AbortController(),
        timer: remaining === undefined ? undefined : setTimeout(() => clear(run), remaining) };
      active.set(run, item);
    }
    signal = AbortSignal.any([signal, item.stop.signal]);
    const exchange = transport.folder;
    const sent = Date.now();
    const { pending } = await exchange(run, session.token, signal);
    if (!pending || !Number.isInteger(pending.remaining_ms) || pending.remaining_ms < 1 || pending.remaining_ms > 120_000
      || typeof pending.step !== "string" || !/^[0-9a-f-]{36}$/.test(pending.step) || !pending.input) return true;
    const until = Math.min(sent + pending.remaining_ms, session.expires ?? Infinity);
    if (signal.aborted || Date.now() >= until) return true;
    const saved = session.results[pending.step];
    const edit = pending.name === "folder_edit";
    const move = pending.name === "folder_move";
    if (move && (!session.moving || !writing?.mover?.enabled())) return true;
    if ((edit || move) && (!writing?.editor?.enabled() || !session.edit)) return true;
    if (pending.name === "folder_create" || edit || move) {
      if (!writing?.enabled() || !session.create || !session.grants) return true;
      const result = saved ?? await writing.answer(chat, run, pending, session.grants, signal, until, () => exchange(run, session.token, signal), () => list());
      signal.throwIfAborted();
      const noted = await control<FolderResult>("remember", { run, step: pending.step, result });
      signal.throwIfAborted();
      if (enabled() && writing.enabled() && (!(edit || move) || writing.editor?.enabled()) && (!move || writing.mover?.enabled())) await exchange(run, session.token, signal, noted);
      return true;
    }
    const { version, ...result }: LocalResult = saved ?? await perform(run, pending, until, signal, session.versions ?? {}).catch((error): FolderResult => ({
      step: pending.step, error: "refused",
      text: error instanceof ChangedDocument ? "File changed and can no longer be read. Discard earlier parts." : "Could not read this document or folder.",
    }));
    signal.throwIfAborted();
    if (Date.now() >= until || !enabled()) return true;
    const noted = await control<FolderResult>("remember", { run, step: pending.step, result, version });
    signal.throwIfAborted();
    if (Date.now() < until && enabled()) await exchange(run, session.token, signal, noted);
    return true;
  };

  return {
    writing, blocked, startOver, trusted, selected, full: (ids: readonly string[]) => ids.length >= MAX_FOLDERS, refresh, reread: () => list(), enabled, choose, add, remove: (chat: string, id: string) => change("remove", id, chat),
    forget: (id: string) => change("remove", id), prepare, answer,
    /** The steps of a reply as they stand here: one whose folder was taken off is over, also before the service was told. A new file may have been made just before, so that is being checked until the journal was asked. */
    partsOf: ({ run, parts }: AssistantMessage): readonly MessagePart[] => {
      const last = parts.at(-1);
      if (!cut().includes(run.id) || last?.type !== "tool" || !last.name.startsWith("folder_") || last.state !== "input-available") return parts;
      if (WRITES.includes(last.name)) return [...parts.slice(0, -1), { ...last, checking: true }];
      return [...parts.slice(0, -1), { ...last, state: "output-error", error: "refused", output: { text: REMOVED } }];
    },
    finish: (run: string) => { keys.delete(run); cut.update((all) => all.filter((one) => one !== run)); clear(run); return control("finish", { run }); },
  };
}

export type Folders = ReturnType<typeof createFolders>;
