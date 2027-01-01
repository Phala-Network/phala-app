// createDocuments(engine.documents, sealed device, lifetime) owns one window.
// open a listed record or { chat, from, text } from a reply. Opening writes nothing.
// current() holds the editor text. Feed newer records to receive when the chat changes.
// change(markdown, letters) takes one whole edit, including an AI replacement.
// save before asking the AI, on Done and on leaving. Lock input during the AI call.
// status() says saved, device or unsafe. Ask before closing if still unsafe.
// pending() lists waiting sessions. For deleted(), offer keep() or discard().
// resume on startup, return to the page and reconnect. It takes over closed windows.
// flush before ending the lifetime. An abort alone models a sudden close.
// Use engine.documents.list, erase, deleted and restore for the chat's own records.
import { signal } from "nsh";
import { draftWindow, lockOf, SESSION } from "./drafts";
import type { DocumentRecord, documentRecords } from "./records";
import { type ChatRecord, type ChatStorage, inTurns, RevisionConflict } from "./storage";
import { decode, documentIn, encode, MAX_STORED, validDocument } from "./stored";
import { ChatError } from "./types";

export const MAX_DOCUMENT = 100_000;
export const MAX_DOCUMENTS = 50;
const id = () => crypto.randomUUID();
type Reply = { chat: string; from: string; text: string };
interface Session extends DocumentRecord { window: string }
export type Pen = ReturnType<ReturnType<typeof createDocuments>["open"]>;

/** Leave damaged sessions and those of later versions alone. */
function sessionIn(record: ChatRecord) {
  if (!record.chat.startsWith(SESSION)) return;
  try {
    const item = decode<Session>(record.data);
    if (typeof item.window === "string" && typeof item.chat === "string" && Number.isSafeInteger(item.revision)
      && item.revision >= 0 && validDocument(item.value) && SESSION + item.value.session === record.chat) return item;
  } catch { return; }
}

export function createDocuments(service: ReturnType<typeof documentRecords>, device: ChatStorage | undefined, lifetime: AbortSignal) {
  const pending = signal<readonly ReturnType<typeof writer>[]>([]);
  const until = lifetime.aborted ? Promise.resolve() : new Promise<void>((resolve) => lifetime.addEventListener("abort", () => {
    for (const pen of pending()) pen.stop();
    resolve();
  }, { once: true }));
  const alone = inTurns();
  const start = async () => {
    const window = id();
    const locks = device && draftWindow(device, window);
    await locks?.hold(until);
    return { window, locks, page: await locks?.holder?.(lockOf(window)) };
  };
  let owner = start();
  // A lock failure must still allow service saves.
  void owner.catch(() => {});
  const claim = async () => {
    const before = owner;
    const { locks, page, window } = await before;
    if (locks?.holder && await locks.holder(lockOf(window)) !== page && before === owner) owner = start();
    return owner;
  };

  function writer(source: DocumentRecord, left?: ChatRecord) {
    const current = signal(source);
    const deleted = signal(false);
    const full = signal(false);
    const dirty = signal(Boolean(left));
    const kept = signal<DocumentRecord | undefined>(left ? source : undefined);
    const status = (): "saved" | "device" | "unsafe" => !dirty() ? "saved" : kept() === current() ? "device" : "unsafe";
    let recovered = Boolean(left);
    let disk = left;
    let owned = owner;
    let local: ReturnType<typeof setTimeout> | undefined;
    let idle: ReturnType<typeof setTimeout> | undefined;
    let limit: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      clearTimeout(local);
      clearTimeout(idle);
      clearTimeout(limit);
      local = idle = limit = undefined;
    };
    const turns = inTurns();
    const replace = (next: DocumentRecord) => current.set(next);
    const fresh = () => {
      disk = undefined;
      kept.set(undefined);
      recovered = false;
      owned = owner;
      replace({ ...current(), value: { ...current().value, session: id() } });
    };
    // Device writes never wait for the network. A late cleanup can only remove its own revision.
    const note = () => turns("device", async () => {
      if (!device || lifetime.aborted) return;
      const lock = await claim().catch(() => undefined);
      if (!lock) return;
      const { window } = lock;
      if (owned !== owner) fresh();
      if (lifetime.aborted) return;
      const next = current();
      try {
        if (!dirty()) {
          if (disk) await device.remove({ chat: disk.chat, revision: disk.revision });
          disk = undefined;
          kept.set(undefined);
        } else if (kept() !== next) {
          const key = SESSION + next.value.session;
          const revision = disk ? disk.revision + 1 : Date.now();
          const record = { chat: key, id: key, revision, data: encode({ ...next, window } satisfies Session) };
          await device.write({ ...record, follows: Boolean(disk) });
          disk = record;
          kept.set(next);
        }
      } catch (error) {
        if (error instanceof RevisionConflict || (error instanceof ChatError && error.kind === "notFound")) fresh();
        // A full disk leaves the previous record intact. Saving to the service still goes on.
      }
    });
    const finish = async () => {
      stop();
      dirty.set(false);
      pending.update((all) => all.filter((one) => one !== pen));
      await note();
    };
    const copy = () => {
      deleted.set(false);
      replace({ ...current(), revision: 0, value: { ...current().value, id: id(), copy: true } });
    };
    const send = async () => {
      stop();
      full.set(false);
      for (;;) {
        await note();
        if (lifetime.aborted || !dirty() || deleted()) return;
        const sent = current();
        const { chat, value } = sent;
        let revision = sent.revision + 1;
        if (!sent.revision && !value.copy) {
          const list = await service.list(chat, true);
          if (list.length >= MAX_DOCUMENTS && !await service.exists(chat, value.id)) return full.set(true);
        }
        if (lifetime.aborted) return;
        try {
          await service.write(sent);
        } catch (error) {
          if (!(error instanceof RevisionConflict)) throw error;
          const there = documentIn(error.current);
          if (there?.erased) return deleted.set(true);
          if (!there || there.session !== value.session || (recovered && there.text !== value.text)) {
            copy();
            continue;
          }
          revision = error.current.revision;
          if (there.text !== value.text) {
            // Only the original writer knows that its current words came later.
            await claim();
            if (owned !== owner) continue;
            replace({ ...current(), revision });
            continue;
          }
        }
        if (lifetime.aborted) return;
        recovered = false;
        replace({ ...current(), revision });
        if (current().value.text === value.text) return finish();
        // Another key while saving. Keep its timers and its words.
        await note();
        return;
      }
    };
    const save = () => turns("service", async () => {
      try { await send(); } catch {
        // Offline, binned or out of room. Resume tries again.
        await note().catch(() => {});
      }
    });
    const later = () => void save();
    const pen = {
      current, status, deleted, full, save, note, stop,
      receive(next: DocumentRecord) {
        if (!dirty() && next.value.id === current().value.id && next.revision > current().revision) {
          replace({ ...next, value: { ...next.value, session: id() } });
        }
      },
      change(text: string, letters = text.length): boolean {
        if (lifetime.aborted || !Number.isSafeInteger(letters) || letters < 0 || letters > MAX_DOCUMENT || text.length > MAX_STORED) return false;
        if (text === current().value.text) return true;
        replace({ ...current(), value: { ...current().value, text } });
        if (!dirty()) {
          dirty.set(true);
          pending.update((all) => [...all, pen]);
        }
        clearTimeout(local);
        local = setTimeout(() => void note().catch(() => {}), 300);
        clearTimeout(idle);
        idle = setTimeout(later, 10_000);
        limit ??= setTimeout(later, 120_000);
        return true;
      },
      async keep() {
        if (!deleted()) return;
        copy();
        await save();
      },
      discard: () => turns("service", async () => {
        await finish();
        if (disk && !dirty()) {
          // The device refused the removal. Keep it listed until the user can retry.
          dirty.set(true);
          pending.update((all) => [...all, pen]);
          throw new Error("This session could not be removed.");
        }
      }),
    };
    if (left) pending.update((all) => [...all, pen]);
    return pen;
  }

  const open = (source: Reply | DocumentRecord) => writer("value" in source
    ? { ...source, value: { ...source.value, session: id() } }
    : { chat: source.chat, revision: 0, value: { role: "document", id: id(), from: source.from, session: id(), text: source.text } });
  const flush = async () => { for (const pen of pending()) await pen.save(); };
  const resume = () => alone("resume", async () => {
    const { locks, window } = await claim();
    if (device && locks) {
      const windows = new Set<string>();
      for (const record of await device.heads()) {
        const item = sessionIn(record);
        if (item) windows.add(item.window);
      }
      // Hold the old lock too. Even a completely full disk can be read and sent.
      for (const other of windows) {
        if (other === window || !await draftWindow(device, other).hold(until, true)) continue;
        for (const record of await device.heads()) {
          const item = sessionIn(record);
          if (!item || item.window !== other || lifetime.aborted) continue;
          writer({ chat: item.chat, revision: item.revision, value: item.value }, record);
        }
      }
    }
    if (!pending().length) return;
    const gone = await service.gone?.([...new Set(pending().map((pen) => pen.current().chat))]).catch((): string[] => []);
    for (const pen of pending()) if (gone?.includes(pen.current().chat)) await pen.discard();
    await flush();
  });
  return { open, pending, resume, flush };
}
