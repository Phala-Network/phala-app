import { signal } from "nsh";
import type { ComposerDraft, createUnsent } from "../unsent";
import { joinDrafts } from "./drafts";
import type { ChatEngine, Draft } from "./engine";
import type { NativeFolders } from "./folder-read";
import { activePath, attachmentsOf, textOf } from "./tree";
import { ChatError, type Message, type ToolPart } from "./types";

type Composer = Pick<ReturnType<typeof createUnsent>, "draft" | "writeDraft" | "flush" | "lasting" | "waiting">;
type Engine = Pick<ChatEngine, "refresh" | "checkpoint" | "state" | "saved">;
/** What a change takes out of a text and puts in, as whole lines, with those around it. */
export interface Change {
  /** Of the first line that differs, counted from 1. */
  line: number;
  above: readonly string[];
  removed: readonly string[];
  added: readonly string[];
  below: readonly string[];
}
/** A file that a rewind would touch. `kept`: it stays as it is. */
export interface Rewound { path: string; /** Its former name, if it was moved. */ restore?: string; /** It cannot be looked at now. */ waiting?: boolean; /** It may still have this name: whether it was moved is not certain. */ former?: string; moves?: readonly [string, string][]; created: boolean; kept: boolean; /** Its folder, and the steps to undo. Without them it cannot be put back here. */ grant?: string; steps?: readonly string[] }
/** A file that was left out: with its folder where two of them have one of this path, and as in `Rewound`. */
export type Left = string | { path: string; grant?: string; waiting?: boolean; former?: string };
/** How a rewind ended: what stayed as it was, that it is not finished, or that it never began. */
export type Outcome = readonly Left[] | "stopped" | "changed";

type Decision = "files" | "endHere";
type Undoing = "trash" | "back";

export type Approval = Record<string, { grant: string; path: string; action: Undoing }[]>;
const approvalOf = (files: readonly Rewound[]): Approval => {
  const approved = new Map<string, Approval[string]>();
  for (const { steps = [], grant, path, created, kept } of files) {
    if (kept || !grant) continue;
    for (const step of steps) {
      const entries = approved.get(step) ?? [];
      entries.push({ grant, path, action: created ? "trash" : "back" });
      approved.set(step, entries);
    }
  }
  return Object.fromEntries(approved);
};
/** Whether a rewind would now do something that the user did not read. */
export const addsTo = (seen: readonly Rewound[], now: readonly Rewound[]) => {
  const known = approvalOf(seen);
  return Object.entries(approvalOf(now)).some(([step, files]) => files.some(({ grant, path, action }) =>
    !known[step]?.some((file) => file.grant === grant && file.path === path && file.action === action)));
};

interface Point {
  /** Includes messages on other branches. Older receipts have no last ID. */
  lastMessage?: string;
  revision: number;
  parent: string | null;
  message: Draft;
  draft: Draft;
  runs: string[];
  /** What the person agreed to, by step and file. */
  approved: Approval;
  /** Paths that files in several folders have. */
  twice?: string[];
  /** Files of this chat that this computer cannot put back. */
  left?: Left[];
  /** Of each file that was moved, the names it had here, the last one first. */
  names?: string[][];
}
interface Pending {
  id: string;
  phase: "prepare" | "files" | "paused" | "chat" | "draft";
  paused: string[];
  data: Point;
  pristine: boolean;
  skipped: string[];
}

function proposal({ folder, path, before, after }: Record<string, unknown>) {
  if (typeof folder !== "number" || !Number.isSafeInteger(folder) || folder < 0 || typeof path !== "string" ||
    !/\.(md|txt|csv)$/i.test(path) || typeof before !== "string" || !before || typeof after !== "string") return;
  return { folder, path, before, after };
}

/** The native part names a file by each step that is left of it. It is where the last of them put it, and the names before that are no files. */
export function whereNow(paths: readonly string[], names: readonly (readonly string[])[] = []): string[] {
  const last = new Set(names.map((all) => all.find((name) => paths.includes(name))));
  return paths.filter((path) => last.has(path) || !names.some((all) => all.includes(path)));
}

/** As many lines show on each side as in a unified diff. */
const AROUND = 3;

export function changeOf(from: string, to: string): Change {
  const [old, next] = [from.split("\n"), to.split("\n")];
  const most = Math.min(old.length, next.length);
  let start = 0;
  while (start < most && old[start] === next[start]) start++;
  let end = 0;
  while (end < most - start && old[old.length - 1 - end] === next[next.length - 1 - end]) end++;
  return {
    line: start + 1, above: old.slice(Math.max(0, start - AROUND), start),
    removed: old.slice(start, old.length - end), added: next.slice(start, next.length - end),
    below: old.slice(old.length - end, old.length - end + AROUND),
  };
}

/** The change as it stands in the file now. Nothing where the host would refuse it. */
function located(bytes: Uint8Array, { before, after }: { before: string; after: string }): Change | undefined {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r\n?/g, "\n");
  const parts = text.split(before);
  return parts.length === 2 && before !== after ? changeOf(text, parts.join(after)) : undefined;
}

/** Whether a step wrote to a file, or may have. */
const mayHaveWritten = ({ name, state, error, output }: ToolPart) => (name === "folder_create" || name === "folder_edit" || name === "folder_move")
  && (state === "input-available" || !error || Boolean(output?.text?.startsWith("Could not verify")));

const draftOf = ({ text, attachments, research }: ComposerDraft): Draft => ({ text, attachments, research });
const conflict = () => new ChatError("conflict", "The conversation changed. Check it before rewinding.");
const unavailable = () => new ChatError("folderUnavailable", "Rewind is unavailable.");

export function createEditor(account: string, host: NativeFolders, enabled: () => boolean) {
  const pending = signal<ReadonlySet<string>>(new Set());
  /** Time of the change in milliseconds since the Unix epoch. */
  type Backup = { path: string; run: string; step: string; at: number };
  const backups = signal<readonly (Backup & {chat: string; grant: string; folder: string; waiting: boolean; /** The copy is not there any more. */ gone?: boolean})[]>([]);
  const review = signal<ReadonlyMap<string, readonly Backup[]>>(new Map());
  const waiting = signal<ReadonlyMap<string, readonly string[]>>(new Map());
  const paused = signal<ReadonlyMap<string, readonly Left[]>>(new Map());
  const outcomes = signal<ReadonlyMap<string, Outcome>>(new Map());
  const starting = signal(true);
  const blocked = (chat: string) => starting() || pending().has(chat);
  let retry: ((refresh: boolean) => Promise<void>) | undefined;
  const attach = (engine: Engine, box: Composer, lifetime: AbortSignal) => {
    const control = async <T>(action: string, args: object = {}): Promise<T> => {
      lifetime.throwIfAborted();
      const reply = await host.control(account, JSON.stringify({ action, ...args }));
      lifetime.throwIfAborted();
      return JSON.parse(reply);
    };
    const find = (id: string) => engine.state().conversations.find((chat) => chat.id === id);
    const note = (chat: string, outcome?: Outcome) => outcomes.update((all) => {
      const next = new Map(all);
      if (outcome) next.set(chat, outcome); else next.delete(chat);
      return next;
    });
    const release = (chat: string) => pending.update((all) => {
      const next = new Set(all);
      next.delete(chat);
      return next;
    });
    const pause = (chat: string, paths?: readonly Left[]) => paused.update((all) => {
      const next = new Map(all);
      if (paths) next.set(chat, paths); else next.delete(chat);
      return next;
    });
    type Receipt = Rewound & { grant: string; steps: string[] };
    type Untouched = { untouched: true; path: string; steps: string[] };
    const preview = async (chat: string, runs: string[]) => {
      const receipts = await control<(Receipt | Untouched)[]>("preview", { chat, runs });
      const files = receipts.filter((item): item is Receipt => !("untouched" in item));
      return { files, receipts };
    };
    /** Each file where it is now. Files of one path are told apart by what is still to be undone. `ended`: nothing waits for those that cannot be looked at. */
    const placed = async (chat: string, { runs, twice = [], names }: Point, skipped: readonly string[], ended = false): Promise<Left[]> => {
      const paths = whereNow(skipped, names);
      const isTwice = paths.some((path) => twice.includes(path));
      if (!isTwice && !(ended && paths.length)) return paths;
      const { files } = await preview(chat, runs).catch((error) => { if (isTwice) throw error; return { files: [] }; });
      return paths.flatMap((path): Left[] => {
        const those = files.filter((file) => file.path === path && (twice.includes(path) || file.waiting));
        return those.length ? those.map(({ grant, waiting }) => ({ path, ...twice.includes(path) && { grant }, ...ended && waiting && { waiting } })) : [path];
      });
    };
    const resume = async (chat: string, record: Pending, decision?: Decision) => {
      const { id, data } = record;
      const advance = (phase: string) => control<Pending>("rewind", { chat, id, phase });
      const resuming = record.phase === "paused";
      if (resuming || record.phase === "prepare" || (record.phase === "files" && record.pristine)) {
        await engine.refresh(chat);
        const current = find(chat);
        const ready = current && !current.body && !current.behind && !current.binnedUntil;
        const sameLast = data.lastMessage && current?.messages.at(-1)?.id === data.lastMessage;
        // A reconnect must not hide a new question, even after some files went back.
        if (resuming && (!ready || (!decision && !sameLast))) {
          release(chat);
          note(chat, "stopped");
          return;
        }
        const confirmed = resuming && decision && data.lastMessage && !sameLast;
        if ((!resuming || record.pristine) && (!ready || (current.state !== data.revision && !confirmed) ||
          !activePath(current).some((item) => item.id === data.message.id && !item.erased))) {
          await advance("cancel");
          pause(chat);
          release(chat);
          throw conflict();
        }
      }
      if (record.phase === "prepare" || record.phase === "files" || record.phase === "paused") {
        record = await advance(resuming && decision ? decision : "files");
      }
      if (record.phase === "paused") {
        pause(chat, await placed(chat, data, record.paused));
        release(chat);
        note(chat, "stopped");
        return;
      }
      pause(chat);
      if (record.phase === "chat") {
        if (record.skipped.length) await status();
        await engine.refresh(chat);
        await engine.checkpoint(chat, data.parent);
        record = await advance("draft");
      }
      if (record.phase !== "draft") throw unavailable();
      await box.flush();
      lifetime.throwIfAborted();
      if (!find(chat) || !box.lasting()) throw unavailable();
      box.writeDraft((current) => {
        // After a restart the draft write may already be durable. Preserve
        // anything typed during recovery and never request an automatic send.
        const restored = joinDrafts(data.message, data.draft);
        const matches = (draft: Draft) => current.text === draft.text &&
          current.attachments.map((part) => part.id).join() === draft.attachments?.map((part) => part.id).join();
        const extra = matches(data.draft) || matches(restored) || (!current.text && !current.attachments.length)
          ? restored : joinDrafts(data.message, current);
        return { ...extra, reading: current.reading };
      }, chat);
      await box.flush();
      if (!box.lasting()) throw unavailable();
      const there = new Set(record.skipped);
      const stayed = [...await placed(chat, data, record.skipped, true), ...(data.left ?? []).filter((one) => typeof one !== "string" || !there.has(one))];
      await advance("done");
      note(chat, stayed);
      release(chat);
      return stayed;
    };
    const finish = async (chat: string, record: Pending, decision?: Decision) => {
      note(chat);
      if (record.phase === "paused") {
        pause(chat, whereNow(record.paused, record.data.names));
        if (box.waiting(chat) || find(chat)?.messages.some((m) => m.role === "assistant" && m.status === "streaming")) {
          release(chat);
          note(chat, "stopped");
          return;
        }
        pending.update((all) => new Set(all).add(chat));
      }
      try {
        return await resume(chat, record, decision);
      } catch (error) {
        note(chat, pending().has(chat) ? "stopped" : "changed");
        if (paused().has(chat)) release(chat);
        throw error;
      }
    };
    const status = async () => {
      const { rewinds, review: copies, waiting: drives, backups: all } = await control<{
        rewinds: Record<string, Pending>; review: Record<string, Backup[]>; waiting: Record<string, string[]>; backups: ReturnType<typeof backups>;
      }>("recovery");
      backups.set(all ?? []);
      review.set(new Map(Object.entries(copies ?? {})));
      waiting.set(new Map(Object.entries(drives ?? {})));
      return rewinds;
    };
    const dismiss = async (chat: string, run: string, step: string) => {
      await control("dismissBackup", { chat, run, step });
      await status();
    };
    /** Goes on with one that could not be finished. */
    const retryChat = async (chat: string, decision?: Decision) => {
      if (outcomes().get(chat) !== "stopped" || (decision === "endHere" && !paused().has(chat))) return;
      note(chat);
      try {
        const record = (await status())[chat];
        if (record) await finish(chat, record, decision);
        else { pause(chat); release(chat); }
      } catch {
        if (pending().has(chat) || paused().has(chat)) note(chat, "stopped");
      }
    };
    let scanned = false;
    let scanning: Promise<void> | undefined;
    const discover = async () => {
      const rewinds = await status();
      scanned = true;
      const found = Object.entries(rewinds).filter(([chat]) => !pending().has(chat));
      pending.update((all) => new Set([...all, ...found.map(([chat]) => chat)]));
      starting.set(false);
      // How each ended stands in its chat.
      await Promise.allSettled(found.map(([chat, record]) => finish(chat, record)));
    };
    // A locked keychain can fail the first scan. Wait for load before trying,
    // then share one scan between foreground and folder refresh.
    const recover = () => scanning ??= discover().finally(() => {
      starting.set(false);
      scanning = undefined;
    });
    retry = async (refresh) => {
      if (scanning) return scanning;
      if (starting()) return;
      if (!scanned) return recover();
      if (refresh || waiting().size) await status();
      for (const chat of new Set([...pending(), ...paused().keys()])) await retryChat(chat);
    };
    /** The messages from this one on, and the runs that wrote them. */
    const from = (chat: string, messageId: string) => {
      const current = find(chat);
      const path = current ? activePath(current) : [];
      const index = path.findIndex((m) => m.id === messageId);
      const message = path[index];
      if (!message || message.role !== "user" || message.erased) throw conflict();
      const later: Message[] = path.slice(index);
      return { message, later, runs: [...new Set(later.flatMap((item) => item.role === "assistant" ? [item.run.id, ...item.responses.map((r) => r.runId)] : []))] };
    };
    const inspect = async (chat: string, messageId: string) => {
      const { later, runs } = from(chat, messageId);
      const { files, receipts } = await preview(chat, runs);
      const known = new Set(files.flatMap(({ steps }) => steps));
      const pairs = new Set(receipts.flatMap((item) => "untouched" in item
        ? item.steps.map((step) => JSON.stringify([step, item.path]))
        : (item.moves ?? []).map((pair) => JSON.stringify(pair))));
      const steps = later.flatMap(({ parts }) => parts).filter((part) => part.type === "tool");
      const placeOf = ({ input }: ToolPart) => `${input.folder} ${input.path}`;
      const listed = new Set(steps.filter(({ callId }) => known.has(callId)).map(placeOf));
      // Of another computer, of a folder that was taken off, or not certain.
      const left = new Map(steps.flatMap((part): Left[] => {
        if (!mayHaveWritten(part)) return [];
        if (part.name === "folder_move" && Array.isArray(part.input.moves)) {
          const isCertain = part.state === "output-available" && !part.error;
          return part.input.moves.filter((pair) => typeof pair?.from === "string" && typeof pair.to === "string" && !pairs.has(JSON.stringify([part.callId, pair.to])))
            .map(({ from, to }) => isCertain ? to : { path: to, former: from });
        }
        const path = part.input.path;
        return typeof path === "string" && !listed.has(placeOf(part)) ? [path] : [];
      }).map((one) => [JSON.stringify(one), one]));
      return { files, left: [...left.values()] };
    };
    /** What a rewind to this message would do now. */
    const look = async (chat: string, messageId: string): Promise<Rewound[]> => {
      const { files, left } = await inspect(chat, messageId);
      return [...files, ...left.map((one) => ({ ...typeof one === "string" ? { path: one } : one, created: false, kept: true }))];
    };
    const rewind = async (chat: string, messageId: string, agreed: readonly Rewound[]) => {
      const current = find(chat);
      if (blocked(chat) || paused().has(chat) || !current || current.temporary || current.binnedUntil || current.body || current.behind ||
        current.state === undefined || box.waiting(chat) || current.messages.some((m) => m.role === "assistant" && m.status === "streaming")) throw unavailable();
      const { message, runs } = from(chat, messageId);
      pending.update((all) => new Set(all).add(chat));
      let record: Pending;
      try {
        await engine.saved();
        await box.flush();
        const draft = box.draft(chat);
        if (!box.lasting() || draft.reading.length || draft.goesTo) throw unavailable();
        const { files, left } = await inspect(chat, messageId);
        const data: Point = {
          lastMessage: current.messages.at(-1)?.id, revision: current.state, parent: message.parentId, draft: draftOf(draft),
          message: { id: message.id, text: textOf(message), attachments: attachmentsOf(message) },
          runs, left, approved: approvalOf(agreed),
          names: files.flatMap(({ moves = [], restore }) => moves.length ? [[...moves.map(([, to]) => to), ...restore ? [restore] : []]] : []),
          twice: files.flatMap(({ path, grant }) => files.some((other) => other.path === path && other.grant !== grant) ? path : []),
        };
        record = await control<Pending>("rewind", { chat, id: crypto.randomUUID(), phase: "prepare", data });
      } catch (error) {
        release(chat);
        throw error;
      }
      return finish(chat, record);
    };
    return {
      look, rewind, recover, paused, pending, outcomes, waiting, review, backups, dismiss, enabled,
      again: (chat: string) => retryChat(chat, "files"),
      endHere: async (chat: string) => {
        await retryChat(chat, "endHere");
        if (paused().has(chat)) throw unavailable();
      },
      forget: (chat: string) => note(chat),
    };
  };
  /** The text from before a change that could not be verified. */
  const copy = (chat: string, run: string, step: string) => host.read(account, JSON.stringify({ chat, run, step, backup: true }));
  return { attach, enabled, proposal, located, copy, blocked, retry: (refresh = false) => retry?.(refresh) };
}

export type Editor = ReturnType<typeof createEditor>;
