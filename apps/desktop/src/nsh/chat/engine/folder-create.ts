// A pending event is never permission. Only the originating device can fetch
// and renew the same step, and Rust checks the grant again before publication.
import { signal } from "nsh";
import { utf8 } from "../service/bytes";
import type { Move, Mover } from "./folder-move";
import type { Change, Editor } from "./folder-edit";
import type { FolderCleanup, NativeFolders, Trusted } from "./folder-read";
import { ChatError, type AssistantMessage, type FolderResult, type FolderStep, type ToolPart } from "./types";

type Mode = "auto" | "manual";
export interface Document {
  moves?: readonly Move[];
  change?: Change;
  folder: number;
  path: string;
  content?: string;
  before?: string;
  after?: string;
  beforeInvisible?: number[];
  afterInvisible?: number[];
  rows?: string[][];
  /** Zero-based numeric column indices by row in the workbook. */
  numeric?: number[][];
  /** UTF-16 offsets into content, for marking hidden characters. */
  invisible?: number[];
  /** UTF-16 offsets in the final cell text, indexed by row and column. */
  cellInvisible?: number[][][];
}
export interface Question extends Document {
  upgrade?: "move" | "change" | "create";
  chat: string;
  run: string;
  step: string;
  grant: string;
  allow: () => void;
  deny: () => void;
}

export function invisibleOffsets(content: string) {
  return Array.from(content.matchAll(/(?![ \n])[\p{White_Space}\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu), (match) => match.index);
}

// Keep the synchronous card and Manual display in step with the native
// writer. The original proposal is still sent unchanged on Allow.
function table(path: string, rows: string[][]) {
  const csv = /\.csv$/i.test(path);
  const numeric: number[][] = [];
  const cells = rows.map((row) => {
    const numbers: number[] = [];
    numeric.push(numbers);
    return row.map((cell, column) => {
      if (/^[+-]?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(cell) && (csv || !cell.startsWith("+"))) {
        const digits = cell.replace(/[-+.]/g, "").replace(/^0+/, "");
        const value = Number(cell);
        if (digits.length <= 15 && (!digits || Math.abs(value) >= 2 ** -1022)) {
          if (csv) return cell;
          numbers.push(column);
          return String(value);
        }
      }
      if (!csv) return cell;
      return cell.replace(/((?:^|[;|\t\r\n])(?:(?![\t\r\n])["\p{White_Space}\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}])*)([=+@＝＋－＠-])/gu, "$1'$2");
    });
  });
  const cellInvisible = cells.map((row) => row.map(invisibleOffsets));
  return { rows: cells, cellInvisible, ...(csv ? {} : { numeric }) };
}

function document({ folder, path, content, rows }: ToolPart["input"]): Document | undefined {
  if (typeof folder !== "number" || !Number.isSafeInteger(folder) || folder < 0 || typeof path !== "string") return;
  if (/\.(md|txt)$/i.test(path) && typeof content === "string" && rows === undefined) {
    return { folder, path, content, invisible: invisibleOffsets(content) };
  }
  if (/\.(csv|xlsx)$/i.test(path) && content === undefined && Array.isArray(rows) && rows.length
    && rows.every((row) => Array.isArray(row) && row.length && row.every((value) => typeof value === "string"))) return { folder, path, ...table(path, rows) };
}

export function createWriter(account: string, host: NativeFolders, enabled: () => boolean, cleanup?: FolderCleanup, editor?: Editor, mover?: Mover) {
  const control = async <T>(action: string, args: object): Promise<T> => JSON.parse(await host.control(account, JSON.stringify({ action, ...args })));
  const modes = signal<ReadonlyMap<string, Mode>>(new Map());
  const questions = signal<readonly Question[]>([]);
  cleanup?.add(async (chats) => {
    modes.update((saved) => {
      const next = new Map(saved);
      for (const chat of chats) next.delete(chat);
      return next;
    });
  });
  const mode = (chat: string) => modes().get(chat);
  const setMode = async (chat: string, value?: Mode) => {
    const manual = await control<boolean>("mode", { chat, manual: value === undefined ? undefined : value === "manual" });
    if (typeof manual !== "boolean") throw new ChatError("folderUnavailable", "Folder setting unavailable.");
    const next: Mode = manual ? "manual" : "auto";
    modes.update((saved) => new Map(saved).set(chat, next));
    return next;
  };
  const outcome = (chat: string, run: string, step: string) => control<FolderResult | null>("outcome", { chat, run, step });

  const answer = async (chat: string, run: string, pending: FolderStep, grants: readonly string[], signal: AbortSignal,
    until: number, fetch: () => Promise<{ pending?: FolderStep }>) => {
    const { step, input } = pending;
    if (utf8(JSON.stringify(input)).length > 65536) return { step, text: "File too large.", error: "tooLarge" } satisfies FolderResult;
    const edit = pending.name === "folder_edit";
    const move = pending.name === "folder_move";
    const doc = move ? mover?.proposal(input) : edit ? editor?.proposal(input) : document(input);
    const grant = doc && grants[doc.folder];
    if (!doc || !grant) return { step, text: "Invalid folder request.", error: "invalid" } satisfies FolderResult;
    const prior = await outcome(chat, run, step);
    if (prior) return prior;
    const check = () => {
      signal.throwIfAborted();
      if (!enabled() || ((edit || move) && !editor?.enabled()) || (move && !mover?.enabled()) || Date.now() >= until) throw new ChatError("interrupted", "The folder step expired.");
    };
    const renew = async () => {
      check();
      const sent = Date.now();
      const next = (await fetch()).pending;
      if (!next || next.step !== step || next.name !== pending.name || JSON.stringify(next.input) !== JSON.stringify(input)
        || !Number.isInteger(next.remaining_ms) || next.remaining_ms < 1 || next.remaining_ms > 120_000) {
        throw new ChatError("notFound", "This folder step is no longer pending.");
      }
      until = sent + next.remaining_ms;
      check();
    };
    const selected = await setMode(chat);
    check();
    const list = await control<Trusted[]>("folders", { chat });
    check();
    const current = Array.isArray(list) && list.find((g) => g.id === grant && g.chats.includes(chat));
    if (!current) throw new ChatError("folderUnavailable", "Folder permission unavailable.");
    let expected: string | undefined;
    if (move) {
      const plan = await control<FolderResult | { expected: string }>("move", { run, step, input, until });
      if (!("expected" in plan)) return plan;
      expected = plan.expected;
      check();
    }
    const scopes = ["read", "create", "change", "move"];
    const required = move ? "move" : edit ? "change" : "create";
    const upgrade = scopes.indexOf(current.scope) < scopes.indexOf(required) ? required : undefined;
    const approved = selected === "manual" || Boolean(upgrade);
    if (approved) {
      const shown: Document = { ...doc };
      if (edit) {
        shown.change = await host.read(account, JSON.stringify({ run, folder: doc.folder, path: doc.path, until }))
          .then((bytes) => editor?.located(bytes, { before: doc.before ?? "", after: doc.after ?? "" })).catch(() => undefined);
        check();
        if (!shown.change) return { step, text: "Cannot locate this passage. Read again.", error: "refused" } satisfies FolderResult;
      }
      let decide = (_answer: boolean) => {};
      const choice = new Promise<boolean>((resolve) => { decide = resolve; });
      const question: Question = { ...shown, upgrade, chat, run, grant, step, allow: () => decide(true), deny: () => decide(false) };
      questions.update((all) => [...all, question]);
      signal.addEventListener("abort", question.deny);
      try {
        for (;;) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const pulse = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), Math.min(30_000, Math.max(1, (until - Date.now()) / 2))); });
          const allowed = await Promise.race([choice, pulse]);
          clearTimeout(timer);
          check();
          if (allowed === false) return { step, text: "Denied. Do not retry.", error: "refused" } satisfies FolderResult;
          await renew();
          if (allowed) break;
        }
      } finally {
        questions.update((all) => all.filter((q) => q !== question));
        signal.removeEventListener("abort", question.deny);
      }
    }
    check();
    if (upgrade) {
      await control("upgrade", { run, folder: doc.folder, id: grant, scope: upgrade, until });
      check();
    }
    const result = await control<FolderResult>(move ? "move" : edit ? "edit" : "create", { run, step, input, until, approved, expected });
    if ((edit || move) && result.error) await editor?.retry(true);
    return result;
  };

  // An ended run no longer accepts POSTs. Restore its tool part from this
  // device's sealed journal, then use the ordinary revisioned message save.
  const recover = async (chat: string, reply: AssistantMessage) => {
    const last = reply.parts.at(-1);
    if (last?.type !== "tool" || (last.name !== "folder_create" && !(mover && last.name === "folder_move") && !(editor && last.name === "folder_edit")) || last.state !== "input-available") return;
    const result = await outcome(chat, reply.run.id, last.callId);
    if (!result) return;
    const part: ToolPart = { ...last, output: { text: result.text }, state: result.error ? "output-error" : "output-available", error: result.error };
    return part;
  };

  const card = (chat: string, run: string, part: ToolPart) => {
    if (part.state !== "output-available" || part.error) return;
    const doc = part.name === "folder_edit" ? editor?.proposal(part.input) : part.name === "folder_create" ? document(part.input) : undefined;
    if (!doc) return;
    const context = part.name === "folder_edit" && editor ? async () => {
      const bytes = await host.read(account, JSON.stringify({ chat, run, step: part.callId, context: true }));
      return editor.located(bytes, { before: doc.before ?? "", after: doc.after ?? "" });
    } : undefined;
    return { ...doc, context, step: part.callId, open: () => host.read(account, JSON.stringify({ chat, run, step: part.callId })) };
  };
  return { editor, mover, enabled, mode, setMode, questions, card, answer, outcome, recover };
}

export type Writer = ReturnType<typeof createWriter>;
