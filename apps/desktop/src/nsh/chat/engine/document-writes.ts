// Only the app which sent this question may write. A tool part is a hint to
// fetch, never permission. Keep the run proof and the last intent sealed here.
import { toHex, utf8 } from "../service/bytes";
import { draftWindow } from "./drafts";
import { type Pen, MAX_DOCUMENTS, timely } from "./documents";
import { type DocumentRecord, type documentRecords } from "./records";
import { type ChatStorage } from "./storage";
import { decode, encode } from "./stored";
import { type ChatTransport, type FilePart, type FolderResult, type FolderStep, type ToolPart, type Turn } from "./types";

interface Journal {
  token: string;
  chat: string;
  target?: DocumentRecord;
  step?: string;
  result?: FolderResult;
}
interface Page {
  service: ReturnType<typeof documentRecords>;
  source: (file: FilePart) => Pen | undefined;
  pen: (record: DocumentRecord) => Pen | undefined;
  show: (pen: Pen, previous?: Pen) => void;
  letters: (text: string) => number;
}

export function replaceOnce(text: string, old: string, replacement: string) {
  const at = text.indexOf(old);
  if (!old || at < 0 || text.indexOf(old, at + 1) >= 0) return;
  return text.slice(0, at) + replacement + text.slice(at + old.length);
}

const keyOf = (run: string) => "write-" + run;
export function createWrites(device: Promise<ChatStorage | undefined>, transport: ChatTransport,
  enabled: (model?: string) => boolean, page: Page, lifetime: AbortSignal, connected?: () => Promise<void>) {
  const owners = new Map<string, { release: () => void; pen?: Pen }>();
  lifetime.addEventListener("abort", () => {
    for (const owner of owners.values()) owner.release();
    owners.clear();
  }, { once: true });

  // The service accepts a UUIDv7 for 24 hours. Even a last-minute start
  // has at most 30 minutes to run, plus a minute for the title.
  void device.then(async (disk) => {
    if (!disk?.alone) return;
    const before = Date.now() - 25 * 60 * 60_000;
    for (const { chat, id, revision } of await disk.heads()) {
      const made = /^write-([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.exec(chat);
      if (!made || id !== chat || parseInt(made[1] + made[2], 16) >= before || lifetime.aborted) continue;
      await draftWindow(disk, chat).take(chat, () => disk.remove({ chat, revision }), true);
    }
  }).catch(() => {}); // A failed read or a changed revision waits for another startup.

  const claim = async (disk: ChatStorage, run: string, pen?: Pen) => {
    if (owners.has(run)) return true;
    let release = () => {};
    const until = new Promise<void>((resolve) => { release = resolve; });
    const held = await timely(draftWindow(disk, keyOf(run)).hold(until, true)).catch(() => false);
    if (!held || lifetime.aborted) { release(); return false; }
    owners.set(run, { release, pen });
    return true;
  };

  const prepare = (chat: string, turn: Turn) => {
    if (turn.document) return Promise.resolve(turn.document);
    if (!enabled(turn.model) || !transport.document || turn.resume || turn.plan || turn.research || turn.folder || turn.compaction) return;
    const question = turn.messages.at(-1);
    if (question?.role !== "user") return;
    const file = question.parts.findLast((part) => part.type === "file");
    const pen = file && page.source(file);
    const target = pen?.current();
    if (target && (target.chat !== chat || pen?.deleted())) return;
    return remember(chat, turn, pen, target && file ? { ...target, value: { ...target.value, text: file.text } } : undefined);
  };

  const remember = async (chat: string, turn: Turn, pen?: Pen, target?: DocumentRecord) => {
    try {
      const disk = await timely(device);
      if (!disk || !await claim(disk, turn.id, pen)) return;
      const key = keyOf(turn.id);
      const token = toHex(crypto.getRandomValues(new Uint8Array(32)));
      await timely(disk.write({ chat: key, id: key, revision: 1, follows: false, data: encode({ token, chat, target } satisfies Journal) }));
      return { open: Boolean(target), token };
    } catch {
      owners.get(turn.id)?.release();
      owners.delete(turn.id);
    }
  };

  const perform = async (item: Journal, run: string, reply: string, { step, input, name }: FolderStep,
    valid: () => boolean, interrupted: boolean, until: number, signal: AbortSignal): Promise<FolderResult> => {
    const fail = (text: string, error: FolderResult["error"] = "invalid") => ({ step, text, error });
    const unavailable = fail("Document unavailable. Do not retry or claim success.", "unavailable");
    const all = await page.service.list(item.chat, true);
    if (interrupted) {
      // A crash between intent and acknowledgement must never apply a second edit.
      const saved = all.find(({ value }) => value.step === step);
      return saved ? { step, text: saved.value.id } : unavailable;
    }
    const create = name === "document_create";
    const target = item.target;
    const owner = owners.get(run);
    if (!valid() || !owner || (!create && !target)) return unavailable;
    const current = all.find(({ value }) => value.id === target?.value.id);
    const fresh = (): DocumentRecord => ({ chat: item.chat, revision: 0, value: {
      role: "document", from: reply, id: crypto.randomUUID(), session: crypto.randomUUID(), text: "",
    } });
    const base = create ? fresh() : current ?? target;
    if (!base || (!base.revision && all.length >= MAX_DOCUMENTS)) return unavailable;
    // Closing and reopening the same document can give it a new editor.
    if (!create && owner.pen && owner.pen.current().value.id !== target?.value.id) return unavailable;
    const pen = create || current ? page.pen(base) : owner.pen;
    if (!pen || pen.deleted()) return unavailable;
    const waiting = pen.waitForInput(until, signal);
    if (waiting) await waiting;
    if (!valid() || pen.deleted()) return unavailable;
    pen.settle();
    if (!create) {
      if (pen.current().value.id !== target?.value.id || (!current && pen.current().revision)) return unavailable;
      if (current) pen.receive(current);
    }
    const before = pen.current().value.text;
    if (name === "document_read" && target) {
      if (utf8(JSON.stringify(before)).length > 384 * 1024) return fail("Document too large.", "tooLarge");
      item.target = pen.current();
      return { step, text: before };
    }
    if (typeof input.text !== "string") return fail("Missing text.");
    const text = create || name === "document_write" && target?.value.text === before ? input.text
      : name === "document_edit" && typeof input.old === "string" ? replaceOnce(before, input.old, input.text) : undefined;
    if (text === undefined || (name === "document_edit" && typeof input.old === "string" && !target?.value.text.includes(input.old))) return fail("Document changed or passage is not unique. Use document_read and try again.");
    if (text === before || !text.trim()) return fail("No change.");
    const letters = page.letters(text);
    if (!valid() || !pen.apply(before, text, letters, step)) return fail("Edit did not fit. Read again.");
    page.show(pen, owner.pen);
    await pen.save();
    // A key, a lost acknowledgement or a conflict may have overtaken the save.
    if (pen.deleted()) return unavailable;
    if (pen.status() === "unsafe" && !(await page.service.list(item.chat, true)).some(({ value }) => value.step === step)) return unavailable;
    if (!create && target?.value.text === before) item.target = { ...pen.current(), value: { ...pen.current().value, text } };
    return { step, text: pen.current().value.id };
  };

  const answer = async (chat: string, reply: string, run: string, signal: AbortSignal, shown: Pick<ToolPart, "callId" | "name">) => {
    const disk = await device;
    const key = keyOf(run);
    const record = await disk?.record(key, key);
    if (!disk || !record || !transport.document || signal.aborted || !await claim(disk, run)) return;
    const item = decode<Journal>(record.data);
    if (!enabled()) await connected?.();
    if (item.chat !== chat || !enabled() || signal.aborted) return;
    const sent = Date.now();
    const { pending } = await transport.document(run, item.token, signal);
    if (!pending || !Number.isInteger(pending.remaining_ms) || pending.remaining_ms > 120_000
      || !/^[a-f0-9-]{36}$/.test(pending.step) || !pending.name.startsWith("document_")) return;
    const until = sent + pending.remaining_ms;
    const valid = () => !signal.aborted && !lifetime.aborted && enabled() && owners.has(run) && Date.now() < until;
    if (!valid()) return;
    if (pending.step !== shown.callId || pending.name !== shown.name) {
      await transport.document(run, item.token, signal, { step: pending.step, error: "invalid", text: "The announced step does not match." });
      return;
    }
    let revision = record.revision;
    const note = () => disk.write({ chat: key, id: key, revision: ++revision, follows: true, data: encode(item) });
    const interrupted = item.step === pending.step;
    if (!interrupted) {
      item.step = pending.step;
      item.result = undefined;
      await note();
    }
    if (!item.result && valid()) {
      item.result = await perform(item, run, reply, pending, valid, interrupted, until, signal);
      await note();
    }
    if (item.result && valid()) await transport.document(run, item.token, signal, item.result);
  };

  const finish = async (run: string) => {
    owners.get(run)?.release();
    owners.delete(run);
    await (await device)?.remove({ chat: keyOf(run), any: true });
  };
  return { prepare, answer, finish, owns: (run: string) => owners.has(run) };
}

export type Writes = ReturnType<typeof createWrites>;
