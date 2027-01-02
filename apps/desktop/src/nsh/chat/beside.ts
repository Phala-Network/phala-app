// The documents beside the open chat, for its page: which there are, the one that is open, and the one that
// goes along with the next question. What is written and how it is saved is in `engine/documents.ts`.
import { cleanup, computed, effect, lifecycle, signal, untracked } from "nsh";
import { roomFor } from "./attachments";
import type { createUnsent } from "./unsent";
import { notify } from "../ui/Notifications";
import { createDocuments, MAX_DOCUMENTS, type Pen } from "./engine/documents";
import { SESSION } from "./engine/drafts";
import type { DocumentRecord, documentRecords } from "./engine/records";
import type { ChatStorage } from "./engine/storage";
import { documentBackup } from "./engine/document-backup";
import { MAX_STORED, type StoredDocument } from "./engine/stored";
import { type Attachment, type ChatModel, type Project, type Conversation, type FilePart } from "./engine/types";
import { t } from "./i18n";
import { fileName, titleOf } from "./preview/find";
import { lettersIn } from "./preview/writing";
import { utf8 } from "./service/bytes";

/** What it is called in lists: its heading, or else how it begins. */
export function documentTitle({ text, copy }: Pick<StoredDocument, "text" | "copy">): string {
  const first = text.trimStart().split("\n", 1)[0]!.slice(0, 80).replace(/^[#>\-*\s]+/, "").replace(/[*_`]/g, "").trim();
  const title = titleOf("document", text) ?? (first || t("preview.document"));
  return copy ? t("document.copyOf", { title }) : title;
}
export const documentFile = (value: StoredDocument, ending = "md") => fileName({ kind: "document", title: documentTitle(value) }, "").replace(/md$/, ending);

/** A document of the open chat as it is now. `pen`: it has words that the service does not have. */
export interface Entry { record: DocumentRecord; pen?: Pen }

interface BesideOptions {
  service: ReturnType<typeof documentRecords>;
  storage: Pick<ChatStorage, "records">;
  /** This device's own storage, if it has any. */
  device: Promise<ChatStorage | undefined>;
  /** Whether the service offers documents. Without it nothing of them shows. */
  offered: () => boolean;
  /** Whether it said so since the page opened, and not only before. */
  confirmed: () => boolean;
  /** Whether the service can be asked now. */
  reachable: () => boolean;
  chat: () => Conversation;
  /** The chats that changed at the service just now. */
  changed: () => readonly string[];
}

/** How often what is not saved is tried again while the service can be asked. */
const AGAIN = 120_000;
/** Changes come in groups. */
const PAUSE = 300;
/** How long is waited for what is being saved at the end of the page, and for the device. */
const LAST = 2000;
const late = () => new Promise<undefined>((resolve) => setTimeout(resolve, LAST));

export function createBeside({ service, storage, device, offered, confirmed, reachable, chat, changed }: BesideOptions) {
  const { list } = service;
  const core = signal<ReturnType<typeof createDocuments> | undefined>(undefined);
  const lifetime = new AbortController();
  // Also while they are not offered: words may wait here from before.
  const begun = device.then((own) => ({ own, read: true }), () => ({ own: undefined, read: false }));
  void begun.then(({ own }) => { if (!lifetime.signal.aborted) core.set(createDocuments(service, own, lifetime.signal)); });
  cleanup(() => void Promise.race([untracked(core)?.flush(), late()]).catch(() => {}).finally(() => lifetime.abort()));

  /** What a closed window left could not be read. */
  const failed = signal(false);
  let recovery: Promise<void> | undefined;
  const resume = () => untracked(() => { recovery = core()?.resume().then(() => failed.set(false), () => failed.set(true)); });
  // At the start, back on the page, and when the service can be asked or offers documents again.
  effect(() => {
    reachable();
    confirmed();
    if (lifecycle() === "background") untracked(() => void core()?.flush());
    else if (core()) resume();
  });
  const pending = () => core()?.pending() ?? [];
  effect(() => {
    if (!(failed() || (pending().length && reachable()))) return;
    const timer = setInterval(resume, AGAIN);
    return () => clearInterval(timer);
  });

  /** The chat whose documents show. */
  const here = computed(() => {
    const { id, temporary, binnedUntil, messages, body } = chat();
    return core() && offered() && !temporary && !binnedUntil && (messages.length || body) ? id : undefined;
  });
  /** The one document at hand. `shows`: it is open. `goes`: it goes along with the next question, also once it was closed where it covers the chat. */
  const chosen = signal<{ pen: Pen; shows: boolean; goes: boolean } | undefined>(undefined);
  /** What waits for its files, by chat, with the document that was at hand at the press of Send. */
  const taken = signal<Readonly<Record<string, FilePart | null>>>({});
  /** The editor has words that its pen does not have yet. */
  const behind = signal(false);
  const shown = computed(() => { const one = chosen(); return one?.shows && one.pen.current().chat === here() ? one.pen : undefined; });
  // Whoever leaves it has it saved.
  effect(() => { const one = shown(); return one && (() => untracked(() => void one.save())); });
  /** `stays`: it still goes along with the next question. */
  const close = (stays?: boolean) => chosen.update((one) => stays && one?.goes ? { ...one, shows: false } : undefined);
  // A conflict can give a waiting pen a new id when it saves.
  const unseen = new Set<Pen>();
  /** It is deleted, in whatever way: nothing of it goes anywhere. */
  const forget = (id: string) => {
    for (const pen of unseen) if (pen.current().value.id === id) unseen.delete(pen);
    if (chosen()?.pen.current().value.id === id) chosen.set(undefined);
    listed.update(({ chat: one, all }) => ({ chat: one, all: all.filter(({ value }) => value.id !== id) }));
    taken.update((all) => Object.fromEntries(Object.entries(all).filter(([, file]) => file?.id !== id)));
  };

  const listed = signal<{ chat?: string; all: readonly DocumentRecord[] }>({ all: [] });
  let latest = 0;
  const refresh = async () => {
    const [id, one] = untracked(() => [here(), chosen()?.pen]);
    if (!id) return;
    const before = one && untracked(one.current);
    const stored = untracked(saved);
    const turn = ++latest;
    const whole = await list(id, true).catch(() => undefined);
    const all = whole ?? await list(id).catch(() => undefined);
    // What was saved here meanwhile may not be in it: another look follows.
    if (!all || turn !== latest || untracked(here) !== id || untracked(saved) !== stored) return;
    const has = (list: readonly DocumentRecord[]) => list.some(({ value }) => value.id === taken()[id]?.id);
    if (whole && has(untracked(listed).all) && !has(all)) taken.update((waiting) => ({ ...waiting, [id]: null }));
    listed.set({ chat: id, all });
    // What was done here meanwhile is newer than this list.
    if (!one || one !== untracked(chosen)?.pen || before!.chat !== id || untracked(one.current) !== before) return;
    const now = all.find(({ value }) => value.id === before.value.id);
    if (now) one.receive(now);
    else if (whole && before.revision && untracked(one.status) === "saved") {
      if (untracked(shown)) notify(t("document.goneElsewhere"), "neutral");
      forget(before.value.id);
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const soon = (wait: number) => { clearTimeout(timer); timer = setTimeout(() => void refresh(), wait); };
  cleanup(() => clearTimeout(timer));
  // A recovered document may finish saving before the first list for this chat arrives.
  let writing: readonly Pen[] = [];
  effect(() => {
    const now = pending();
    untracked(() => {
      const id = here();
      const done = writing.filter((one) => !now.includes(one) && !one.deleted() && one.current().revision && one.current().chat === id).map((one) => one.current());
      writing = now;
      if (!done.length) return;
      const previous = listed().chat === id ? listed().all : [];
      listed.set({ chat: id, all: [...previous.filter(({ value }) => !done.some((one) => one.value.id === value.id)), ...done] });
    });
  });
  const saved = computed(() => [...pending(), chosen()?.pen].map((one) => one?.current()).map((now) => now && `${now.value.id} ${now.revision}`).join());
  effect(() => { saved(); if (here()) untracked(() => soon(listed().chat === here() ? PAUSE : 0)); });
  effect(() => { const chats = changed(); untracked(() => { if (here() && chats.includes(here()!)) soon(PAUSE); }); });

  const entries = computed((): readonly Entry[] => {
    const id = here();
    const own = id ? pending().filter((one) => one.current().chat === id) : [];
    const mine = new Set(own.map((one) => one.current().value.id));
    const stored = listed().chat === id ? listed().all.filter(({ value }) => !mine.has(value.id)) : [];
    return [...stored.map((record) => ({ record })), ...own.map((one) => ({ record: one.current(), pen: one }))]
      .sort((a, b) => documentTitle(a.record.value).localeCompare(documentTitle(b.record.value)));
  });
  const sentFiles = new WeakMap<FilePart, Pen>();
  const show = (pen: Pen) => {
    unseen.delete(pen);
    chosen.set({ pen, shows: true, goes: true });
  };
  const writer = (record: DocumentRecord) => {
    const open = chosen()?.pen;
    const pen = open?.current().value.id === record.value.id ? open : [...unseen].find((one) => one.current().value.id === record.value.id);
    return pen && pen.current().chat === record.chat && !pen.deleted() ? pen : core()?.open(record, lettersIn(record.value.text));
  };
  /** Whether another may be added. If not it says so. */
  const hasRoom = () => {
    const room = entries().length < MAX_DOCUMENTS;
    if (!room) notify(t("document.full", { count: MAX_DOCUMENTS }), "neutral");
    return room;
  };

  return {
    /** Whether something can be written beside the open chat. */
    able: () => Boolean(here()),
    shown, behind, entries, close, refresh, hasRoom,
    /** Opens a copy of a text from the message `from`. */
    begin(from: string, text: string) {
      if (text.length > MAX_STORED) return notify(t("document.tooLarge"), "neutral");
      if (hasRoom()) show(core()!.open({ chat: here()!, from, text }, lettersIn(text)));
    },
    open({ record, pen }: Entry) {
      const next = pen ?? writer(record);
      if (next) { next.receive(record); show(next); }
    },
    forget, service, taken, sentFiles,
    writing: {
      service, letters: lettersIn,
      source: (file: FilePart) => sentFiles.get(file),
      pen: writer,
      show(pen: Pen, previous?: Pen) {
        if (here() === pen.current().chat && (!shown() || shown() === previous && pen !== previous)) show(pen);
        else if (pen !== shown() && pen.previousEdit()) unseen.add(pen);
      },
    },
    target: () => chosen()?.pen,
    /** Ends the words of one that was deleted elsewhere. Tells whether it could. */
    discard: (one: Pen) => one.discard().then(() => { forget(one.current().value.id); return true; }, () => { notify(t("document.notDiscarded"), "danger"); return false; }),
    /** Whether words are on this page alone. */
    unsafe: () => behind() || pending().some((one) => one.status() === "unsafe"),
    /** Whether this device has words that the service lacks. */
    waits: async () => !(await Promise.race([begun, late()]))?.read || (await core()?.waits() ?? true),
    /** The file that goes with the next question of this chat. */
    file(): FilePart | undefined {
      const { pen, goes } = chosen() ?? {};
      const now = pen?.current();
      // One that the service has may be gone there since: its list tells.
      if (!goes || !now || pen!.deleted() || now.chat !== here() || (now.revision && listed().chat !== now.chat) || !now.value.text.trim()) return undefined;
      const { id, text } = now.value;
      return { type: "file", id, name: documentFile(now.value), mediaType: "text/markdown", size: utf8(text).length, text };
    },
    takeOff: () => chosen.update((one) => one?.shows ? { ...one, goes: false } : undefined),
    sent: (file?: FilePart | null) => { if (!chosen()?.shows && chosen()?.pen.current().value.id === file?.id) chosen.set(undefined); },
    /** These chats with their documents, for a backup, and with the words that only this device has. `unread`: the chats of which one cannot be read. `missed`: so are words that wait on this device. */
    async withDocuments(chats: readonly Conversation[]) {
      await Promise.race([begun.then(() => recovery), late()]);
      // Both before the service is asked: one that is saved meanwhile is in neither otherwise. What recovery has not brought by now is missed.
      const left = await Promise.race([device.then((own) => own?.heads() ?? []).catch(() => undefined), late()]);
      const mine = pending();
      const missed = !left || left.some(({ chat: key }) => key.startsWith(SESSION) && !mine.some((one) => one.holds(key)));
      return documentBackup(storage, chats, mine.map((one) => one.current()), missed);
    },
  };
}

/** Keep the document chosen at Send, even if the user moves on while files are read. */
export function documentDraft(beside: ReturnType<typeof createBeside>, unsent: ReturnType<typeof createUnsent>, selected: () => Conversation, modelIn: (chat: Conversation) => ChatModel | undefined, projects: () => readonly Project[]) {
  /** Whether the model can read the document that is to go along, beside the rest. */
  const documentFits = (file: FilePart, chat = selected()) => roomFor([...unsent.draft(chat.id).attachments, file], modelIn(chat), projects().find(({ id }) => id === chat.project)?.files.reduce((size, { textSize }) => size + textSize, 0)) >= 0;
  /** The document that goes with the next question of the open chat, or with the one that waits for its files. */
  const along = () => { const { goesTo } = unsent.draft(); return goesTo ? beside.taken()[goesTo] ?? undefined : beside.file(); };
  const hold = (chat: Conversation, file?: FilePart | null) =>
    beside.taken.update((all) => ({ ...all, [chat.id]: file && documentFits(file, chat) ? file : null }));
  function withDocument<T>(chat: Conversation, file: FilePart | null | undefined, send: () => T): T {
    const { id } = chat;
    const take = (change: (attachments: readonly Attachment[]) => readonly Attachment[]) => unsent.writeDraft((draft) => ({ ...draft, attachments: change(draft.attachments) }), id);
    const files = file && documentFits(file, chat) ? [{ ...file, id: crypto.randomUUID() }] : [];
    const pen = beside.target();
    const attached = files[0];
    if (attached && pen && pen.current().value.id === file?.id) beside.sentFiles.set(attached, pen);
    if (files.length) take((before) => [...before, ...files]);
    const gone = send();
    if (gone) beside.sent(file);
    else if (attached) {
      beside.sentFiles.delete(attached);
      take((after) => after.filter((part) => part.id !== attached.id));
    }
    return gone;
  }
  return { along, documentFits, hold, withDocument };
}
