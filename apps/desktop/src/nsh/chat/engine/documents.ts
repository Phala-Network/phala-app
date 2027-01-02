// createDocuments(engine.documents, sealed device, lifetime) owns one window.
// open(record or { chat, from, text }, letters?) takes the initial rich-editor count.
// Show current().value.text. Feed receive(record) newer revisions of a clean pen.
// change(before, markdown, letters?) rejects stale or oversized edits with false.
// On false show current text again and keep the refused passage for the user.
// Save on Done, leaving and before a selection rewrite. Chat edits keep typing enabled.
// A conflict or keep() can change current().value.id. Offer keep or discard if deleted().
// status() is saved, device or unsafe. Ask before closing if unsafe. flush before abort.
// Await waits() before sign-out. It cannot see words only in another window's memory.
// Await resume() on startup, return and reconnect. It can reject if recovery fails.
import { signal } from "nsh";
import { draftWindow, lockOf, SESSION } from "./drafts";
import type { DocumentRecord, documentRecords } from "./records";
import { type ChatRecord, type ChatStorage, inTurns, RevisionConflict } from "./storage";
import { sessionIn, type Session } from "./document-backup";
import { documentIn, encode, MAX_STORED } from "./stored";
import { ChatError } from "./types";

export const MAX_DOCUMENT = 100_000;
export const MAX_DOCUMENTS = 50;
const id = () => crypto.randomUUID();
type Reply = { chat: string; from: string; text: string };
export type Pen = ReturnType<ReturnType<typeof createDocuments>["open"]>;

/** Keep the device write in order even if we stop waiting for it. */
export async function timely<T>(work: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("The device did not answer.")), 2000);
  });
  try { return await Promise.race([work, slow]); } finally { clearTimeout(timer); }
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

  function writer(source: DocumentRecord, left?: ChatRecord, visible?: number) {
    const current = signal(source);
    const deleted = signal(false);
    const full = signal(false);
    const dirty = signal(Boolean(left));
    const kept = signal<DocumentRecord | undefined>(left ? source : undefined);
    const status = (): "saved" | "device" | "unsafe" => !dirty() ? "saved" : kept() === current() ? "device" : "unsafe";
    let recovered = Boolean(left);
    let disk = left;
    let previous: ChatRecord | undefined;
    let stalled = false;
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
    const persist = () => turns("device", async () => {
      if (!device || lifetime.aborted) return;
      const lock = await claim().catch(() => undefined);
      if (!lock) return;
      const { window } = lock;
      if (owned !== owner) {
        previous ??= disk;
        fresh();
      }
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
        // Only retire a lost window's record once its words are safe. A window
        // that has already taken it owns the cleanup as well.
        if (previous) {
          const old = previous;
          const other = sessionIn(old)?.window;
          const remove = () => device.remove({ chat: old.chat, revision: old.revision }).catch((error) => {
            if (!(error instanceof RevisionConflict)) throw error;
          });
          if (other && lock.locks) {
            if (lock.page && await device.holder?.(lockOf(other)) === lock.page) await remove();
            else await lock.locks.take(other, remove, true);
          }
          previous = undefined;
        }
      } catch (error) {
        if (error instanceof RevisionConflict || (error instanceof ChatError && error.kind === "notFound")) fresh();
        // A full disk leaves the previous record intact. Saving to the service still goes on.
      }
    });
    const note = async () => {
      if (stalled) return;
      const writing = persist();
      try { await timely(writing); } catch {
        stalled = true;
        kept.set(undefined);
        // A late write may need to be removed or followed by newer words.
        void writing.then(() => { stalled = false; return note(); }, () => { stalled = false; });
      }
    };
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
        if (lifetime.aborted || !dirty() || deleted() || !service.writable()) return;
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
          if (!there || (there.text !== value.text && (recovered || there.session !== value.session))) {
            copy();
            continue;
          }
          revision = error.current.revision;
          if (there.text !== value.text) {
            // Only the original writer knows that its current words came later.
            if (!await timely(claim()).catch(() => undefined) || owned !== owner || current().value.session !== value.session) copy();
            else if (revision > sent.revision) replace({ ...current(), revision });
            else return;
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
    let editor: { settle: () => void; apply: (text: string) => boolean | "plain" } | undefined;
    let composing = false;
    const waiting = new Set<() => void>();
    const composition = (event: { composing: boolean }) => {
      composing = event.composing;
      if (!composing) for (const done of waiting) done();
    };
    let applying: string | undefined;
    // On small screens the document is closed while the question is sent.
    let previousEdit: string | undefined;
    const pen = {
      connect(view: NonNullable<typeof editor>) {
        editor = view;
        return () => {
          if (editor !== view) return;
          editor = undefined;
          composition({ composing: false });
        };
      },
      composition,
      waitForInput(until: number, signal: AbortSignal) {
        if (!composing || signal.aborted) return;
        return new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            waiting.delete(done);
            signal.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, Math.max(0, until - Date.now()));
          signal.addEventListener("abort", done, { once: true });
          waiting.add(done);
        });
      },
      previousEdit: () => previousEdit,
      settle: () => editor?.settle(),
      apply(before: string, text: string, letters: number, step: string): boolean {
        if (current().value.text !== before || deleted() || lifetime.aborted) return false;
        applying = step;
        try {
          if (editor) {
            const edited = editor.apply(text);
            if (edited !== "plain") return edited;
          }
          // A plain editor can mount as soon as change publishes the Markdown.
          const earlier = previousEdit;
          if (editor || !previousEdit) previousEdit = before || undefined;
          if (pen.change(before, text, letters)) return true;
          previousEdit = earlier;
          return false;
        }
        finally { applying = undefined; }
      },
      current, status, deleted, full, save, note, stop,
      holds: (key: string) => disk?.chat === key || previous?.chat === key || SESSION + current().value.session === key,
      receive(next: DocumentRecord) {
        if (!dirty() && !composing && next.value.id === current().value.id && next.revision > current().revision) {
          // A key can still be in the editor. Let the usual conflict save keep both texts.
          editor?.settle();
          if (dirty()) return;
          visible = undefined;
          previousEdit = undefined;
          replace({ ...next, value: { ...next.value, session: id() } });
        }
      },
      change(before: string, text: string, letters?: number): boolean {
        const count = letters ?? text.length;
        if (lifetime.aborted || before !== current().value.text || !Number.isSafeInteger(count) || count < 0) return false;
        const prior = letters === undefined ? before.length : visible ?? 0;
        if ((count > MAX_DOCUMENT && count >= prior) || text.length > MAX_STORED) return false;
        visible = letters;
        if (text === current().value.text) return true;
        if (!applying) previousEdit = undefined;
        replace({ ...current(), value: { ...current().value, text, ...applying && { step: applying } } });
        if (!dirty()) {
          dirty.set(true);
          pending.update((all) => [...all, pen]);
        }
        local ??= setTimeout(() => { local = undefined; void note(); }, 300);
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
        if ((disk || previous || stalled) && !dirty()) {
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

  const open = (source: Reply | DocumentRecord, letters?: number) => {
    if (!("value" in source)) return writer({ chat: source.chat, revision: 0, value: { role: "document", id: id(), from: source.from, session: id(), text: source.text } }, undefined, letters);
    return pending().find((pen) => !pen.deleted() && pen.current().chat === source.chat && pen.current().value.id === source.value.id)
      ?? writer({ ...source, value: { ...source.value, session: id() } }, undefined, letters);
  };
  const waits = async () => pending().length > 0 || Boolean(device && await timely(device.heads())
    .then((heads) => heads.some((record) => record.chat.startsWith(SESSION)), () => true));
  const flush = async () => { for (const pen of pending()) await pen.save(); };
  const resume = () => alone("resume", async () => {
    const { locks, window } = await timely(claim());
    if (device && locks) {
      const windows = new Set<string>();
      for (const record of await timely(device.heads())) {
        const item = sessionIn(record);
        if (item) windows.add(item.window);
      }
      // Hold the old lock too. Even a completely full disk can be read and sent.
      for (const other of windows) {
        if (other === window) continue;
        // Only a successful read keeps the lock. A failure releases it before rejecting.
        await new Promise<void>((resolve, reject) => {
          locks.take(other, async () => {
            for (const record of await timely(device.heads())) {
              const item = sessionIn(record);
              if (!item || item.window !== other || lifetime.aborted || pending().some((pen) => pen.holds(record.chat))) continue;
              writer({ chat: item.chat, revision: item.revision, value: item.value }, record);
            }
            resolve();
            await until;
          }, true).then(resolve, reject);
        });
      }
    }
    if (!pending().length) return;
    const gone = await service.gone?.([...new Set(pending().map((pen) => pen.current().chat))]).catch((): string[] => []);
    for (const pen of pending()) if (gone?.includes(pen.current().chat)) await pen.discard();
    await flush();
  });
  return { open, pending, waits, resume, flush };
}
