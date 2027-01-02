// Conversations and the runs that answer in them. No UI, storage or platform code.
import { dateFits } from "./auto-delete";
import { type AskingOptions, createAsking } from "./asking";
import type { ComputerOptions } from "./computer";
import { createComputer } from "../package/computer";
import { editsDocuments } from "../package/documents";
import type { OldChats } from "./import-redpill";
import { move, preview } from "./move";
import { isUsable } from "./compaction";
import { createProof } from "./proof";
import { passagesOf } from "./quote";
import { createRecords, documentRecords, type RemovedEntry, type RemovedList, whyUnread } from "./records";
import { cutTitle } from "./reply";
import { planText, plannedFor, workIn } from "./research";
import { offered } from "./trial";
import { createRuns, type RunsOptions } from "./runs";
import { createState, type NewChat } from "./state";
import { BIN, type ChatStorage, type HeadChange, type Shown } from "./storage";
import { NewerVersion } from "./stored";
import { activePath, append, attachmentsOf, choose, eraseFrom, reveal, textOf, versionsOf, withFollowing, withoutFile } from "./tree";
import {
  ChatError, type Attachment, type ChatErrorKind, type ChatState, type ChatTransport, type Conversation,
  type Message, type MessagePart, type Project, type ProjectFile, type UserMessage, type WholeProject,
} from "./types";

interface EngineOptions extends Pick<RunsOptions, "folders" | "device" | "onReply" | "awaited" | "schedule">, Pick<AskingOptions, "contextLength" | "searches" | "readsLinks" | "thinking" | "limit" | "nameOf">, Pick<ComputerOptions, "computerFor" | "originalOf"> {
  transport: ChatTransport;
  storage: ChatStorage;
  /** The account's id at the service, under which the settings are stored. */
  account: string;
  /** The addresses in a text that models may have opened, now that the user sends it. */
  linksToOpen?: (text: string) => readonly string[];
  /** Whether this service currently offers document editing. */
  editsDocuments?: () => boolean;
  /** Whether this model can do a research now. */
  researches?: (model: string) => boolean;
  /** Called with each new state; states are never changed in place. */
  onChange: (state: ChatState) => void;
  /** Called once a message the user sent is stored in its chat. */
  onStored?: (messageId: string) => void;
  /** Called once chats are deleted for good, here or on another device: not before the service has done it. */
  onGone?: (chats: readonly string[]) => void;
  /** Called when chats that were deleted here are back, as they had changed since the user was asked. */
  onBack?: (chats: readonly string[]) => void;
  /** Called once messages are deleted for good. */
  onErase?: (messages: readonly string[]) => Promise<void>;
  /** The pause before a lost stream is opened again, after this many attempts in a row. */
  retryDelay?: (attempts: number) => number;
  /** How long the service may say nothing at all before its stream counts as lost. */
  silence?: number;
  now?: () => number;
  newId?: () => string;
}

export interface Draft {
  /** The message's id, for a caller that has to know it. */
  id?: string;
  text: string;
  attachments?: readonly Attachment[];
  /** It asks for the plan of a research. */
  research?: true;
  /** `false`: the computer was turned off for the new chat that this begins. */
  computer?: false;
  /** The folders that it may read, by id. Without it those that its chat has now. */
  folders?: readonly string[];
  /** Whether the computer was chosen for this question as it was sent. Without it the chat says so. */
  withComputer?: boolean;
}

/** Where the device notes the runs that the user stopped and the service has not confirmed. */
export const STOPS = "chat.stop.";

/** Where it notes the chats that have a folder on this device, by id. */
export const FOLDERS = "chat.folders.";

/** The service writes every 100 ms while a run is followed, and an older one at least every 15 seconds: this is three times in a row that nothing came. */
const SILENCE = 45_000;
/** How often the rest of a chat is asked for by itself, after 1, 2, 4 … 60 seconds. Then the user may. */
const REST_TRIES = 10;

/** The text of a file is there only when it is new. */
export type ProjectDraft = Pick<Project, "name" | "instructions"> & { files: readonly (ProjectFile & { text?: string })[] };

export type ChatEngine = ReturnType<typeof createChatEngine>;

/** What came of something that was to be done to all chats. `left`: not all is done, here or at the service. `unknown`: it is, but something was left alone that this version cannot tell from a project or a computer. */
export type AllDone = "done" | "left" | "unknown";

/** What a question is about whether chats are to go: as they were on the screen when it was asked. What changes until the answer stays. */
export interface Asked {
  chats: readonly Shown[];
  /** There is something that this version cannot tell from a project or a computer. It is left alone. */
  unknown: boolean;
}
/** The same for a message. */
export interface AskedMessage extends Shown { id: string }

export function createChatEngine(options: EngineOptions) {
  const { transport, storage } = options;
  const now = options.now ?? Date.now;
  const newId = options.newId ?? (() => crypto.randomUUID());
  const linksOf = (text: string) => { const links = options.linksToOpen?.(text); return links?.length ? links : undefined; };
  const retryDelay = options.retryDelay ?? ((attempts: number) => Math.min(10_000, 1000 * 2 ** attempts));
  /** Fails like a lost connection when no answer comes. A connection can die without a word, as after sleep. */
  const answered = <T>(task: Promise<T>) => new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ChatError("network", "The service did not answer.")), options.silence ?? SILENCE);
    task.then(resolve, reject).finally(() => clearTimeout(timer));
  });
  const stopKey = `${STOPS}${options.account}.`;
  /** Chats whose messages are being read. */
  const reading = new Map<string, Promise<void>>();

  const chats = createState({ onChange: options.onChange, now, newId });
  const { lifetime, state, publish, find, change, replyOf, messageOf, open, streaming, empty } = chats;

  const records = createRecords({
    storage, account: options.account, find, update: change, onStored: options.onStored, shown: () => state().selectedId, newId, retryDelay, signal: lifetime.signal,
    onSettings: (settings) => publish({ ...state(), settings }),
    onBack: (ids) => void cameBack(ids),
    onUnsaved: (unsaved) => {
      if (Boolean(state().history.unsaved) !== unsaved) publish({ ...state(), history: { ...state().history, unsaved: unsaved || undefined } });
    },
  });
  const { save } = records;
  /** The service can be asked again. What is not delivered now goes with the next look for changes. */
  const back = () => { runs.reconnect(); void storage.deliver?.().catch(() => {}); };
  const proof = createProof({ transport, chats, records, answered, reconnect: back });
  const { verify, prove } = proof;
  const runs = createRuns({
    transport, chats, records, proof, stopKey, now, answered, retryDelay, resting: () => resting,
    folders: options.folders,
    device: options.device, onReply: options.onReply, awaited: options.awaited, schedule: options.schedule,
    filesFor: (conversation) => asking.filesFor(conversation),
    ...createComputer({ chats, records, computerFor: options.computerFor, originalOf: options.originalOf, makeComputer: () => makeComputer() }),
    onLost: () => { doubtSettings(); void hearSettings(); },
    remember: (id, replyId) => asking.remember(id, replyId),
    goOn: (id, compaction) => asking.goOn(id, compaction),
    makeRoom: (id, reply) => asking.makeRoom(id, reply),
  });
  const { followers, cancelling, follow, close, noteEnd, reconnect, cancel, stopping, stop, discard } = runs;
  const asking = createAsking({
    transport, chats, records, now, newId, answered, follow, reconnect,
    foldersIn: (chat) => options.folders?.selected(chat).map(({ id }) => id),
    blocked: options.folders?.writing?.editor?.blocked,
    contextLength: options.contextLength, searches: options.searches, readsLinks: options.readsLinks, thinking: options.thinking, limit: options.limit, nameOf: options.nameOf,
  });
  const { wishes, setMemory, answer, run, free } = asking;

  /** A computer that was deleted here, or in another tab, may still wait for the service. */
  const lookAtComputer = async () => {
    const computerWaits = await records.computerWaits().catch(() => state().computerWaits);
    if (computerWaits !== state().computerWaits) publish({ ...state(), computerWaits });
  };

  let resting = false;
  /** Counts up with each question, so that only the answer to the last one counts. */
  let hearing = 0;
  const doubtSettings = () => {
    hearing++;
    if (state().history.settingsHeard) publish({ ...state(), history: { ...state().history, settingsHeard: undefined } });
  };
  const hearSettings = async () => {
    if (state().history.state !== "ready" || resting) return;
    const asked = ++hearing;
    await records.hearSettings().then(() => {
      if (asked === hearing) publish({ ...state(), history: { ...state().history, settingsHeard: true } });
      void records.removeUploads().catch(() => {});
    }, () => {});
  };
  const computerNow = () => ({ computer: records.computer(), computerReady: Boolean(records.computerPlace()) });
  const makeComputer = () => records.makeComputer().then(() => publish({ ...state(), ...computerNow(), computerFailed: false }), () => publish({ ...state(), computerFailed: true }));

  const load = async () => {
    doubtSettings();
    publish({ ...state(), history: { ...state().history, state: "loading", unreadable: 0 } });
    // First, so that none of these runs is followed.
    const stops = await options.device.keys().catch(() => []);
    for (const key of stops) if (key.startsWith(stopKey)) void cancel(key.slice(stopKey.length));
    try {
      const { conversations, projects, unfinished, settings, settingsUnreadable, notesAside, unreadable } = await records.load();
      // A chat started meanwhile stays.
      const known = new Set(state().conversations.map(({ id }) => id));
      publish({
        ...state(), settings, projects, ...computerNow(), history: { ...state().history, state: "ready", unreadable, settingsUnreadable, notesAside, behind: Boolean(storage.changes) || undefined },
        conversations: [...state().conversations, ...conversations.filter(({ id }) => !known.has(id))],
      });
      await lookAtComputer();
      renewDates();
      records.saveNoted();
      if (!storage.changes) void hearSettings();
      void watch();
      await Promise.all(unfinished.map((id) => read(id).then(() => catchUp(id))));
    } catch {
      publish({ ...state(), history: { ...state().history, state: "failed", unreadable: 0 } });
    }
  };

  let watching = false;
  /** Ends the rest of `watch`. */
  let wake = () => {};
  /** The service was heard, or cannot be: the list is as good as it gets for now. */
  const listed = (unheard?: true) => {
    const { history } = state();
    if (history.behind || history.unheard !== unheard) publish({ ...state(), history: { ...history, behind: undefined, unheard } });
  };
  /** Shows what other devices change, as long as this engine lives. */
  const watch = async () => {
    if (watching || !storage.changes) return;
    watching = true;
    let renewed = false;
    for (let attempts = 0; !lifetime.signal.aborted;) {
      if (resting) {
        await new Promise<void>((resolve) => { wake = resolve; });
        continue;
      }
      try {
        if (!open()) throw new ChatError("network", "There is no channel.");
        if (!state().history.settingsHeard) void hearSettings();
        const { changes, heard } = await storage.changes();
        attempts = 0;
        records.saveNoted();
        if (changes.length && !lifetime.signal.aborted) await take(changes);
        await lookAtComputer();
        // What was done on this device is told before the service is asked.
        if (!heard) continue;
        listed();
        // Now the list is the service's.
        if (!renewed) renewDates();
        renewed = true;
      } catch {
        doubtSettings();
        if (state().channel.state !== "verifying") listed(true);
        await new Promise((resolve) => setTimeout(resolve, retryDelay(attempts++)));
      }
    }
  };
  const take = async (changes: readonly HeadChange[]) => {
    const { added, projects, gone: deleted, hidden, back, settings, settingsUnreadable, unreadable, late } = await records.take(changes);
    const isListed = ({ id }: { id: string }) => Boolean(find(id));
    const gone = [...deleted, ...hidden];
    const goneHere = state().conversations.filter(({ id }) => gone.includes(id)).map(({ id }) => id);
    if (goneHere.length) hide(goneHere);
    if (deleted.length) options.onGone?.(deleted);
    publish({
      ...state(), settings: settings ?? state().settings, ...computerNow(), history: { ...state().history, unreadable, ...(settings || settingsUnreadable) && { settingsUnreadable } },
      conversations: [...state().conversations, ...added.filter((conversation) => !isListed(conversation))],
      projects: [...state().projects.filter(({ id }) => !gone.includes(id) && !projects.some((project) => project.id === id)), ...projects],
    });
    if (back.length) options.onBack?.(back);
    if (added.length) records.saveNoted();
    for (const { chat } of changes) if (late.includes(chat) || find(chat)?.behind) void settle(chat);
    const { selectedId } = state();
    if (find(selectedId)?.body) void read(selectedId);
    else if (changes.some(({ chat }) => chat === selectedId)) goOnWith(selectedId);
  };

  /** Takes over the list as the service has it. False when it could not be asked for all of it, or what was told before came in between. */
  const takeAll = async (): Promise<boolean> => {
    for (let tries = 0; tries < 3; tries++) {
      const now = await records.all().catch(() => undefined);
      if (!now) return false;
      await take(now);
      if (records.chatsIn(now).every(find)) return !now.partial;
    }
    return false;
  };

  /** Another device may have changed the setting, or written while it did not know of the change. What fails is done at the next start. */
  const renewDates = () => {
    if (!offered.autoDelete) return;
    const { autoDeleteDays } = state().settings;
    if (state().conversations.every((chat) => chat.temporary || !(chat.body || chat.messages.length) || dateFits(chat, autoDeleteDays, now()))) return;
    void records.renewDates(now()).catch(() => {});
  };

  /** A reply was being written when this chat was last saved. When it ended meanwhile, nobody has seen it. */
  const catchUp = (id: string) => {
    const conversation = find(id);
    const reply = conversation && activePath(conversation).at(-1);
    if (reply?.role === "assistant" && reply.run.state === "over") noteEnd(id, reply.id);
  };

  /** What is `missing` for now is asked for again. */
  const behindFor = (missing: unknown): Conversation["behind"] => missing instanceof ChatError ? true : missing instanceof NewerVersion ? "newer" : "damaged";
  type Found = Awaited<ReturnType<typeof records.messages>> | undefined;
  /** The chat with what was read of it, if it could be read. */
  const withFound = (conversation: Conversation, found: Found): Conversation => {
    const read = found?.get(conversation.id) ?? "failed";
    if (typeof read === "string") return { ...conversation, body: read };
    return { ...conversation, body: undefined, behind: read.missing ? behindFor(read.missing) : undefined, compactions: read.compactions, messages: read.messages.map((message) =>
      message.role === "assistant" && cancelling.has(message.run.id) && message.run.state === "open" ? stopping(message) : message) };
  };
  /** The next tries for the rest of chats. */
  const tries = new Map<string, ReturnType<typeof setTimeout>>();
  const restDelay = options.retryDelay ?? ((attempts: number) => Math.min(60_000, 1000 * 2 ** attempts));
  /**
   * Takes over the rest of a chat of which not all could be read at once. Until then nothing goes on top of
   * what is here. What may pass, as without a connection, is tried again, and after a while only when the
   * user asks. What does not pass is not: the chat says what it is.
   */
  const settle = async (id: string, attempts = 0): Promise<void> => {
    clearTimeout(tries.get(id));
    tries.delete(id);
    const failure = await records.catchUp(id).then(() => undefined, (error: unknown) => ({ error }));
    if (lifetime.signal.aborted || !find(id)) return;
    if (!failure) return change(id, ({ behind: _, ...conversation }) => conversation);
    const behind = behindFor(failure.error);
    const isOver = behind === true && attempts + 1 >= REST_TRIES;
    change(id, (conversation) => conversation.body === "absent" ? conversation
      : conversation.body || !conversation.messages.length ? { ...conversation, body: whyUnread(failure.error) } : { ...conversation, behind: isOver ? "stopped" : behind });
    if (behind !== true || isOver || tries.has(id)) return;
    tries.set(id, setTimeout(() => { if (!lifetime.signal.aborted && find(id)?.behind) void settle(id, attempts + 1); }, restDelay(attempts)));
  };
  /** Reads a chat that is opened. What this device has of it shows at once, and what is newer comes into its place. */
  const readShown = (id: string) => {
    if (!storage.changes || find(id)?.body !== "absent" || reading.has(id)) return void read(id);
    const task = (async () => {
      const found = await records.messages([id], true).catch(() => undefined);
      const here = found?.get(id);
      if (typeof here !== "object" || !here.messages.length) {
        reading.delete(id);
        return read(id);
      }
      change(id, (conversation) => ({ ...withFound(conversation, found), behind: true }));
      // Without a connection these have to do. What fails is what cannot be read.
      await settle(id);
      reading.delete(id);
      goOnWith(id);
    })();
    reading.set(id, task);
  };
  /** Reads the messages of chats, once, and goes on with the runs they still wait for. */
  const read = async (...ids: string[]): Promise<void> => {
    const unread = new Set(ids.filter((id) => find(id)?.body && !reading.has(id)));
    if (unread.size) {
      const task = records.messages([...unread]).catch(() => undefined).then((found) => {
        for (const id of unread) reading.delete(id);
        publish({ ...state(), conversations: state().conversations.map((conversation) => unread.has(conversation.id) ? withFound(conversation, found) : conversation) });
        for (const id of unread) if (find(id)?.behind === true) void settle(id);
        found?.forEach((_, id) => goOnWith(id));
      });
      for (const id of unread) reading.set(id, task);
    }
    await Promise.all(ids.map((id) => reading.get(id)));
  };

  /** Follows the runs that a chat's messages still wait for, and checks the replies that are whole. */
  const goOnWith = (id: string) => {
    const { messages = [], compactions = [] } = find(id) ?? {};
    for (const message of [...messages, ...compactions]) {
      if (message.role !== "assistant") continue;
      if (message.run.state === "open") void follow(id, message.id);
      else if (message.run.state === "over") void runs.recover(id, message);
      // Tried again now, as only now it is known which reply waits for it.
      else if (message.run.state === "cancelling") cancelling.get(message.run.id)?.();
    }
    prove(id);
  };

  const goOn = () => {
    back();
    proof.proveAll();
    if (!state().history.settingsHeard) void hearSettings();
  };

  /** Shows a conversation. Leaving a temporary one, or one never written in, drops it. */
  const show = (conversations: readonly Conversation[], selectedId: string) => {
    for (const { id, temporary } of conversations) if (temporary && id !== selectedId) discard(id);
    publish({
      ...state(), selectedId,
      conversations: (conversations === state().conversations ? state().conversations : conversations)
        .filter(({ id, temporary, messages, body }) => id === selectedId || (!temporary && (body || messages.length))),
    });
    readShown(selectedId);
    markRead(selectedId);
  };
  const markRead = (id: string) => {
    if (!find(id)?.unread) return;
    change(id, (conversation) => ({ ...conversation, unread: undefined }));
    save(id);
  };
  /** Opens a new chat in place of the open one. */
  const leave = () => {
    const next = empty();
    show([next, ...state().conversations], next.id);
  };
  /** Takes chats out of the list, and ends what goes on in them. What else is kept for them stays until they are gone. */
  const hide = (ids: readonly string[]) => {
    ids.forEach(discard);
    const rest = state().conversations.filter(({ id }) => !ids.includes(id));
    const next = ids.includes(state().selectedId) ? empty() : undefined;
    publish({ ...state(), conversations: next ? [next, ...rest] : rest, selectedId: next?.id ?? state().selectedId });
  };
  /** The same for chats that are gone for good. */
  const drop = (ids: readonly string[]) => {
    hide(ids);
    options.onGone?.(ids);
  };
  /** Lists again what was not deleted, as it is now. */
  const cameBack = async (ids: readonly string[]) => {
    const now = (await records.all()).filter(({ chat, head }) => head && ids.includes(chat));
    await take(now);
    options.onBack?.(ids);
  };
  /** Those of the chats that are stored, or about to be. */
  const kept = (chats: readonly Conversation[]) => chats.filter(({ temporary, body, messages }) => !temporary && (body || messages.length)).map(({ id }) => id);
  /** Deletes these chats for good. Lists again those that could not be, which are read when they are opened. */
  const removeEach = async ({ chats: all, unknown }: Asked, before: readonly Conversation[]): Promise<AllDone> => {
    const left = await records.removeEach(all);
    const back = before.filter(({ id }) => left?.has(id) && !find(id));
    publish({ ...state(), conversations: [...state().conversations, ...back.map((chat): Conversation => ({ ...chat, messages: [], compactions: undefined, body: "absent", behind: undefined }))] });
    // Others tell of it themselves, once it is done.
    if (!storage.changes) options.onGone?.(all.flatMap(({ chat }) => left?.has(chat) ? [] : chat));
    return left ? "left" : unknown ? "unknown" : "done";
  };

  const checkImport = async () => {
    if (!offered.oldChats) throw new ChatError("invalidRequest", "Import is disabled.");
    if (!await records.sync() || !await takeAll()) throw new ChatError("network", "Cannot read the full list.");
  };

  return {
    state,

    /** Reads the saved chats. Call it once at the start, and again after it failed. */
    load,

    /** Checks the channel. Call it once at the start, and again after a failure. */
    verify,

    /** Reads the messages of these chats, as for a search or an export. */
    async readAll(ids: readonly string[] = state().conversations.filter(({ binnedUntil }) => !binnedUntil).map(({ id }) => id)) {
      for (let from = 0; from < ids.length; from += AT_ONCE) await read(...ids.slice(from, from + AT_ONCE));
    },

    /**
     * All chats with their messages, as they are stored now, for a copy of everything. `partial`: the ids of
     * those that are not whole. `unread`: those of which nothing can be read. `waiting`: how many were deleted here that the service still has. `unknown`: how many entries this version cannot tell what they are. `heard`: the service
     * could be asked for all of it. Otherwise it is what this device has.
     */
    async readWhole(): Promise<{ chats: Conversation[]; partial: ReadonlySet<string>; unread: Conversation[]; waiting: number; unknown: number; heard: boolean }> {
      const heard = await records.sync("all") && await takeAll();
      const listed = state().conversations.filter(({ temporary, binnedUntil, body, messages }) => !temporary && !binnedUntil && (body || messages.length));
      const chats: Conversation[] = [];
      const unread: Conversation[] = [];
      const partial = new Set<string>();
      for (let from = 0; from < listed.length; from += AT_ONCE) {
        const part = listed.slice(from, from + AT_ONCE);
        const ids = part.map(({ id }) => id);
        // Without the service, what this device has is read all the same, even if it lost its note of how far that goes.
        const found = await records.messages(ids, false, true).catch((error) => error instanceof ChatError && error.kind === "network" ? records.messages(ids, true, true) : undefined).catch(() => undefined);
        for (const chat of part) {
          // What is being written here is further than what is stored.
          const isAhead = !chat.body && (!records.isStored(chat.id) || streaming(chat.id) || records.unsaved(chat.id));
          const now = find(chat.id) ?? chat;
          const read = found?.get(chat.id);
          if (isAhead && !chat.behind) chats.push(now);
          // What shows is there, also when the copy cannot be read.
          else if (typeof read === "object" || isAhead || (!now.body && now.messages.length)) {
            const { messages, compactions, missing = undefined } = typeof read === "object" ? read : { messages: [], missing: true };
            const own = isAhead || missing ? now.messages.filter(({ id }) => !messages.some((message) => message.id === id)) : [];
            chats.push({ ...now, body: undefined, behind: undefined, compactions, messages: [...messages, ...own].sort((a, b) => a.createdAt - b.createdAt) });
            if (missing || messages.some((message) => attachmentsOf(message).some((part) => part.type === "image" && !part.dataUrl))) partial.add(chat.id);
          } else unread.push(chat);
        }
      }
      return { chats, partial, unread, waiting: await records.waiting(), unknown: records.others() + state().history.unreadable, heard };
    },

    /** Reads a chat as it is stored now, with what other devices changed. Returns how far, as `ChatStorage.readTo`. Rejects when not all of it could be read: a message that another device deleted may still show then. */
    async refresh(id: string): Promise<number> {
      let head = (await storage.heads()).find(({ chat }) => chat === id);
      if (storage.sync) {
        await storage.sync(id);
        // Another tab can advance the list without reading the messages. Cover that
        // state too, but keep it fixed if the chat changes again during the read.
        const current = (await storage.heads(true)).find(({ chat }) => chat === id);
        if (current?.state !== head?.state) {
          head = current;
          await storage.sync(id);
        }
      } else await storage.records([id], () => Infinity);
      // Before the messages are taken over: whatever was deleted up to there is not among them.
      const readTo = await storage.readTo(id);
      if (head) await take([{ chat: id, head }]);
      await read(id);
      await records.catchUp(id);
      return readTo;
    },

    /** Reads what is written in the chats that were not opened yet, the newest first and a part at a time, and tells how many chats are left. Nothing of it stays here. Returns of how many not all could be read. */
    async readTexts(signal: AbortSignal, onRead: (texts: Map<string, Message[]>, left: number) => void): Promise<number> {
      const ids = state().conversations.filter(({ body, binnedUntil }) => body && !binnedUntil).sort((a, b) => b.updatedAt - a.updatedAt).map(({ id }) => id);
      let missing = 0;
      onRead(new Map(), ids.length);
      while (ids.length && !signal.aborted) {
        const part = ids.splice(0, AT_ONCE);
        const { texts, missing: some } = await records.texts(part).catch(() => ({ texts: new Map<string, Message[]>(), missing: part.length }));
        missing += some;
        if (!signal.aborted) onRead(texts, ids.length);
      }
      return missing;
    },

    /** Asks again for the rest of a chat that is `behind`. */
    readRest: (id: string) => {
      change(id, (conversation) => ({ ...conversation, behind: true }));
      return settle(id);
    },

    /** The connection is lost: what another device changes from now on is not known here. */
    disconnected: doubtSettings,

    /** Makes the place for the files of the user's computer, if there is none. */
    makeComputer,

    /** The connection is back: goes on with what waited for it. */
    reconnect: goOn,

    /** While nobody looks, asks for no changes and leaves the replies to the service. What was missed comes at once afterwards. */
    rest(value: boolean) {
      if (resting === value) return;
      resting = value;
      // What another device changes meanwhile may not arrive here.
      if (value) return doubtSettings();
      void hearSettings();
      wake();
      goOn();
    },

    /** Opens a new chat; the one already open when nothing is written in it. */
    create(kind: NewChat = {}) {
      if (!state().created) publish({ ...state(), created: true });
      const selected = find(state().selectedId);
      if (selected && !selected.messages.length && !selected.body && Boolean(selected.temporary) === Boolean(kind.temporary) && selected.project === kind.project) return;
      const conversation = empty(kind);
      show([conversation, ...state().conversations], conversation.id);
    },

    /** Adds a new chat without opening it, as opening it would end a temporary one. Without a message it does not stay. */
    add(): string {
      const conversation = empty();
      publish({ ...state(), conversations: [conversation, ...state().conversations] });
      return conversation.id;
    },

    /** Other conversations keep streaming. */
    select(id: string) {
      if (find(id)) show(state().conversations, id);
    },

    /** Its reply was read without opening the chat. */
    markRead,

    rename(id: string, title: string) {
      const name = title.trim();
      if (!name || !find(id)) return;
      change(id, (conversation) => ({ ...conversation, title: name, renamed: true }));
      save(id);
    },

    pin(id: string, pinned: boolean) {
      change(id, (conversation) => ({ ...conversation, pinned: pinned || undefined }));
      save(id);
    },

    /** Puts a chat into a project, or out of any. Its next reply knows what the project says. */
    setProject(id: string, project: string | undefined) {
      change(id, (conversation) => ({ ...conversation, project }));
      save(id);
    },

    /** Makes a project, or changes `seen`, as it was when the user began: what changed since stays changed. Rejects when it could not be stored. */
    async saveProject({ files, ...draft }: ProjectDraft, seen?: Project): Promise<Project> {
      if (seen && !state().projects.some(({ id }) => id === seen.id)) throw new ChatError("notFound", "The project was deleted.");
      const added = new Map(files.flatMap((file) => file.text === undefined ? [] : [[file.id, file.text] as const]));
      const saved = await records.saveProject({
        id: newId(), createdAt: now(), ...seen, name: draft.name.trim(), instructions: draft.instructions.trim(),
        files: files.map(({ text: _, ...file }) => file),
      }, added, seen);
      publish({ ...state(), projects: [...state().projects.filter(({ id }) => id !== saved.id), saved] });
      return saved;
    },

    /** Deletes a project for good, with its instructions and files. Its chats stay. */
    removeProject(id: string, asked?: Asked) {
      publish({ ...state(), projects: state().projects.filter((project) => project.id !== id) });
      void records.remove(id, asked?.chats[0]);
    },

    /** Lets the models of the open chat search the web, or no longer. */
    setSearch(on: boolean) {
      change(state().selectedId, (conversation) => ({ ...conversation, search: on || undefined }));
      save(state().selectedId);
    },

    /** Lets the models of the open chat use the user's computer, or no longer, as far as the settings let them. */
    setChatComputer(on: boolean) {
      change(state().selectedId, (conversation) => ({ ...conversation, computer: on ? undefined : false }));
      save(state().selectedId);
    },

    /** Lets models use the user's computer, in every chat and on every device, or no longer. */
    setComputer: (on: boolean) => setMemory({ computer: on ? undefined : false }),

    /** Deletes the user's computer with all its files. Tells how that waits for a connection, unless the service has done it. Rejects when that could not be done. */
    async removeComputer() {
      try {
        return await records.removeComputer();
      } finally {
        publish({ ...state(), ...computerNow() });
        await lookAtComputer();
      }
    },

    /** A file that a model gave in the open chat. */
    givenFile: (blob: string) => records.givenFile(state().selectedId, blob),

    /** How long this model thinks in the open chat; empty for as usual. */
    setThinking(model: string, level: string) {
      change(state().selectedId, (conversation) => ({ ...conversation, thinking: { ...conversation.thinking, [model]: level } }));
      save(state().selectedId);
    },

    /** The text of a file of a project. Rejects when it cannot be read. */
    projectFile: (project: string, file: string) => records.projectFile(project, file),

    /** The projects with the texts of their files, for an export, and the names of the files that cannot be read. */
    async wholeProjects(): Promise<{ projects: WholeProject[]; missing: string[] }> {
      const missing: string[] = [];
      const projects = await Promise.all(state().projects.map(async (project) => ({
        ...project, files: (await Promise.all(project.files.map((file) =>
          records.projectFile(project.id, file.id).then((text) => [{ ...file, text }], () => { missing.push(file.name); return []; })))).flat(),
      })));
      return { projects, missing };
    },

    /**
     * Stores chats from a file, a few at a time, and tells how many there are so
     * far. Ends when the signal says so or the service takes no more. Tells what
     * it could not take because of what is in it, and whether it saw the whole file.
     */
    async importChats(chats: readonly Conversation[], projects: readonly WholeProject[], signal: AbortSignal, onProgress: (imported: number) => void) {
      let imported = 0;
      let fresh: Conversation[] = [];
      const refused: { title: string; kind: ChatErrorKind }[] = [];
      let over = false;
      /** Not one by one, as each change draws the list again. A live update may have listed some already. */
      const list = () => {
        publish({ ...state(), conversations: [...state().conversations, ...fresh.filter(({ id }) => !find(id))] });
        fresh = [];
      };
      /** False when the service takes no more. */
      const tried = async (title: string, store: () => Promise<void>) => {
        try {
          await store();
        } catch (error) {
          if (error instanceof ChatError && ["tooLarge", "invalidRequest"].includes(error.kind)) refused.push({ title, kind: error.kind });
          else over = true;
        }
      };
      /** The projects here, by their ids in the file. */
      const places = new Map<string, string>();
      for (const { id, files, ...project } of projects) {
        if (over || signal.aborted) break;
        const same = state().projects.find((here) => here.id === id) ?? state().projects.find(({ name, instructions }) => name === project.name && instructions === project.instructions);
        await tried(project.name, async () => { places.set(id, (same ?? await this.saveProject({ ...project, files: files.map((file) => ({ ...file, id: newId() })) })).id); });
      }
      const waiting = [...chats];
      const lane = async () => {
        for (let next; !over && !signal.aborted && !lifetime.signal.aborted && (next = waiting.shift());) {
          const chat = { ...next, project: next.project && places.get(next.project) };
          await tried(chat.title, async () => {
            await records.add(chat);
            fresh.push({ ...chat, messages: [], documents: undefined, body: "absent" });
            onProgress(imported += 1);
            if (fresh.length === LISTED) list();
          });
        }
      };
      await Promise.all(Array.from({ length: LANES }, lane));
      list();
      // A restored chat may be deleted offline before the next poll. Show its service state first.
      if (offered.oldChats && !lifetime.signal.aborted && chats.some((one) => one.imported?.from === "RedPill")) await takeAll();
      renewDates();
      return { imported, refused, whole: !over && !waiting.length };
    },

    async previewOld(old: OldChats) {
      await checkImport();
      return (await preview(storage, old)).plans;
    },
    async moveChats(old: OldChats, allowed: ReadonlySet<string>, stop: AbortSignal, progress: (done: number) => void) {
      await checkImport();
      const result = await move(storage, old, allowed, AbortSignal.any([stop, lifetime.signal]), progress);
      if (!lifetime.signal.aborted) {
        await takeAll();
        renewDates();
      }
      return result;
    },
    importSettings: (...args: Parameters<typeof records.importSettings>) => offered.oldChats ? records.importSettings(...args).catch(() => false) : Promise.resolve(false),

    /** Takes a chat out of the list, or puts it back. Nothing is deleted. */
    archive(id: string, archived: boolean) {
      const conversation = find(id);
      if (!conversation || conversation.temporary || Boolean(conversation.archived) === archived) return;
      change(id, (current) => ({ ...current, archived: archived || undefined, pinned: archived ? undefined : current.pinned }));
      if (archived && id === state().selectedId) leave();
      save(id);
    },

    /** Puts a chat into the bin. A reply being written goes on, so that nothing is missing when the chat is restored. Tells whether it went there. */
    async bin(id: string) {
      const conversation = find(id);
      if (!conversation || conversation.temporary || conversation.binnedUntil) return false;
      // The service tells the exact time.
      change(id, (current) => ({ ...current, binnedUntil: now() + BIN }));
      if (id === state().selectedId) leave();
      return records.bin(id);
    },

    /**
     * Brings the list to what the service has, before anything is done to all chats: this device may
     * not know them all. Tells whether the service could be asked.
     */
    sync: () => records.sync(),

    /** Puts every chat into the bin. Those that could not go there are back in the list. Tells whether all went, at the service too, or what was left alone. */
    async binAll(): Promise<AllDone> {
      const before = new Set(kept(state().conversations.filter(({ binnedUntil }) => !binnedUntil)));
      publish({
        ...state(),
        conversations: state().conversations.map((conversation) => conversation.binnedUntil || conversation.temporary ? conversation : { ...conversation, binnedUntil: now() + BIN }),
      });
      leave();
      const { left, unknown } = await records.binAll([...before]);
      if (left?.size) {
        publish({
          ...state(),
          conversations: state().conversations.map((conversation) => left.has(conversation.id) && before.has(conversation.id) ? { ...conversation, binnedUntil: undefined } : conversation),
        });
      }
      return left ? "left" : unknown ? "unknown" : "done";
    },

    /** Whether what was deleted can be brought back at all: only the service keeps it. */
    keepsRemoved: Boolean(storage.removed),
    documents: documentRecords(storage, () => editsDocuments && Boolean(options.editsDocuments?.())),
    /** Has a model write one passage of a document anew. */
    rewrite: asking.rewrite,

    /** What was deleted, erased or replaced in the last 7 days. Rejects when the service cannot be asked. */
    removed: (): Promise<RemovedList> => records.removed(),

    /** Brings back one of that. A chat is in the list then, and not in the bin; its links do not come back. */
    async bringBack(entry: RemovedEntry): Promise<void> {
      await records.bringBack(entry);
      if (await records.sync(entry.message && entry.chat)) await takeAll();
      if (entry.message && find(entry.chat)) await settle(entry.chat);
    },

    /** Takes a chat out of the bin. `gone`: it was deleted for good meanwhile. */
    async restore(id: string) {
      const conversation = find(id);
      if (!conversation) return "gone";
      const { binnedUntil } = conversation;
      if (!binnedUntil) return "restored";
      change(id, (current) => ({ ...current, binnedUntil: undefined }));
      const result = await records.restore(id);
      if (result === "restored") save(id);
      else if (result === "gone") drop([id]);
      else change(id, (current) => ({ ...current, binnedUntil }));
      return result;
    },

    /**
     * What a question is about whether these are to go, `all` chats, those in the `bin`, or some by their ids:
     * as they are on the screen now. Ask for it when the question is put, and hand it over with the answer.
     */
    async asked(which: "all" | "bin" | readonly string[]): Promise<Asked> {
      const ids = typeof which !== "string" ? which : kept(state().conversations.filter(({ binnedUntil }) => which === "all" || binnedUntil));
      // A project is no chat, and shows as it was told of last.
      const chats = ids.map((chat) => ({ chat, state: state().projects.some(({ id }) => id === chat) ? records.stateOf(chat) : find(chat)?.state }));
      return { chats, unknown: typeof which === "string" && await records.hasUnknown(which === "bin") };
    },

    /** Brings the list here to what the service has now, before such a question. Tells whether it could be asked. */
    refreshList: async (): Promise<boolean> => await records.sync() && takeAll(),

    /** Deletes the chats in the bin for good that the user was asked about. Those that could not be deleted, or are no more as they were shown, are back. */
    async emptyBin(asked?: Asked): Promise<AllDone> {
      const these = asked ?? await this.asked("bin");
      const before = state().conversations;
      hide(these.chats.map(({ chat }) => chat));
      return removeEach(these, before);
    },

    /** Deletes a chat for good, from the bin or not, if it is still as the user was asked about it. Otherwise it is back. */
    remove(id: string, asked?: Asked) {
      if (!find(id)) return;
      const isStored = kept([find(id)!]).length > 0;
      const as = asked?.chats[0] ?? { chat: id, state: find(id)!.state };
      hide([id]);
      if (!isStored) return void options.onGone?.([id]);
      void records.remove(id, as).then(() => { if (!storage.changes) options.onGone?.([id]); });
    },

    /** Deletes every conversation that the user was asked about. Settings stay. Those that could not be deleted, or are no more as they were shown, are back. */
    async removeAll(asked?: Asked): Promise<AllDone> {
      const these = asked ?? await this.asked("all");
      const { conversations: before } = state();
      const gone = new Set(these.chats.map(({ chat }) => chat));
      // And what is not stored at all.
      const unstored = new Set(before.map(({ id }) => id));
      for (const id of kept(before)) unstored.delete(id);
      for (const { id } of before) if (gone.has(id) || unstored.has(id)) discard(id);
      const next = empty();
      publish({ ...state(), conversations: [next, ...before.filter(({ id }) => !gone.has(id) && !unstored.has(id))], selectedId: next.id });
      return removeEach(these, before);
    },

    setInstructions(instructions: string) {
      // Nobody saw the ones that this would replace.
      if (state().history.state !== "ready" || state().history.settingsUnreadable) return;
      const change = { instructions: instructions.trim() };
      publish({ ...state(), settings: { ...state().settings, ...change } });
      records.saveSettings(change);
    },

    /** Lets models read the pages that the user links, or no longer. */
    setLinks: (links: boolean) => setMemory({ links }),

    /** Turns it on or off, or changes the list. Off, nothing is used or added, and the list stays. */
    setMemory,

    /** Deletes each chat for good so many days after its last message, or never. Rejects when it could not be set. */
    async setAutoDelete(days: number | undefined) {
      await records.autoDelete(days, now());
      publish({ ...state(), settings: { ...state().settings, autoDeleteDays: days } });
      // A message may have been sent meanwhile.
      renewDates();
    },

    /** End the selected branch explicitly, including before its first message. */
    async checkpoint(id: string, parent: string | null) {
      if (!options.folders?.writing?.editor?.blocked(id) || !find(id) || (parent && !messageOf(id, parent))) {
        throw new ChatError("conflict", "The return point is unavailable.");
      }
      change(id, (chat) => ({ ...chat, chosen: { ...(parent ? reveal(chat, parent) : chat).chosen, [parent ?? ""]: "" } }));
      save(id);
      await records.saved();
      if (records.storedChoice(id, parent ?? "") !== "" || find(id)?.chosen[parent ?? ""] !== "") throw new ChatError("conflict", "The return point could not be saved.");
    },

    /** Sends to a conversation, the selected one unless another is named. Returns whether it was accepted. */
    send(draft: Draft, model: string, to = state().selectedId): boolean {
      const conversation = find(to);
      const parts = draftParts(draft);
      if (!conversation || conversation.body || !parts.length || !free(conversation.id)) return false;
      const { id } = conversation;
      const message: UserMessage = {
        role: "user", id: draft.id ?? newId(), parentId: activePath(conversation).at(-1)?.id ?? null, createdAt: now(), parts, links: linksOf(draft.text),
        research: draft.research && options.researches?.(model) ? {} : undefined,
      };
      change(id, (current) => append({ ...current, title: current.title || firstLine(message), ...draft.computer === false && !current.messages.length && { computer: false } }, message));
      answer(id, message.id, model, undefined, draft);
      return true;
    },

    /** Starts a research below its plan, with the steps as the user left them on the card. Again below the same plan it is another version. `start` begins the message that says so. */
    startResearch(planId: string, steps: readonly string[], start: string, model: string) {
      const id = state().selectedId;
      const plan = messageOf(id, planId);
      if (!plan || !free(id)) return;
      const message: UserMessage = { role: "user", id: newId(), parentId: plan.id, createdAt: now(), parts: [{ type: "text", text: planText(start, steps) }], research: { steps } };
      change(id, (current) => append(current, message));
      answer(id, message.id, model);
    },

    /** Tells the research that writes this reply something more, or to write the report now. */
    steer: (replyId: string, said: { text?: string; finish?: boolean }) => transport.steer(replyOf(state().selectedId, replyId)!.run.id, said),

    /** Stops a conversation's reply, else the selected one's, and keeps what arrived. */
    stop: (id = state().selectedId) => stop(id),

    /** Asks again, for another version of a reply. With a wish, the model reads the reply and what should be different. */
    retry(replyId: string, model: string, wish?: string) {
      const id = state().selectedId;
      const reply = replyOf(id, replyId);
      if (!reply?.parentId || messageOf(id, reply.parentId)?.erased || !free(id)) return;
      // A research costs so much that it only starts from the card of its plan.
      if (!wish?.trim() && plannedFor(find(id)!, reply)) return;
      const path = activePath(find(id)!);
      const again = wish?.trim() && textOf(reply)
        ? { wish: wish.trim(), messages: path.slice(0, path.findIndex((message) => message.id === replyId) + 1) }
        // One that failed is asked for in the same way.
        : reply.status === "error" ? wishes.get(replyId) : undefined;
      answer(id, reply.parentId, model, again);
    },

    /** Goes on with a reply that ended early, in a run of its own. */
    resume(replyId: string) {
      const id = state().selectedId;
      const reply = replyOf(id, replyId);
      const goesOn = reply && (reply.truncated || reply.status === "interrupted" || (reply.status !== "done" && workIn(reply.parts) > 0));
      if (!reply || !goesOn || activePath(find(id)!).at(-1)?.id !== replyId || !free(id)) return;
      const previous = followers.get(replyId);
      if (previous) close(previous);
      run(id, reply, { resume: true });
    },

    /** Sends another version of a message, in the selected chat unless another is named. Its attachments stay. Returns whether it was accepted. */
    edit(messageId: string, { id: newVersion = newId(), text, ...chosen }: Pick<Draft, "id" | "text" | "folders" | "withComputer">, model: string, id = state().selectedId): boolean {
      const original = messageOf(id, messageId);
      if (original?.role !== "user") return false;
      const parts = draftParts({ text, attachments: attachmentsOf(original) });
      if (!parts.length || !free(id)) return false;
      const message: UserMessage = { ...original, id: newVersion, createdAt: now(), undated: undefined, parts, links: linksOf(text),
        // The steps are those of the old text. With another one it is a message like any other.
        research: original.research?.steps ? undefined : original.research };
      change(id, (current) => append(current, message));
      answer(id, message.id, model, undefined, chosen);
      return true;
    },

    /** What a question is about whether a message of the open chat is to go: the chat as it is on the screen now. */
    askedMessage: (id: string): AskedMessage => ({ chat: state().selectedId, id, state: find(state().selectedId)?.state }),

    /**
     * Deletes the message that the user was asked about, with all that follow it if they said so, in every
     * version. With nothing left the chat goes into the bin. Rejects when it could not be done, and with
     * `conflict` when anything in the chat changed since: then the chat shows what there is now.
     */
    async erase(message: string | AskedMessage, following: boolean) {
      const { chat: id, id: messageId, state: shown } = typeof message === "string" ? this.askedMessage(message) : message;
      const conversation = find(id);
      if (!conversation || !messageOf(id, messageId)) return;
      if (streaming(id)) throw new ChatError("busy", "A reply is being written.");
      const local = following ? withFollowing(conversation.messages, messageId).map((one) => one.id) : [messageId];
      const stored = conversation.temporary ? { ids: [], others: false } : await records.erase(id, messageId, following, shown, local).catch(async (error) => {
        // A document alone can change the chat state without changing any message.
        if (error instanceof ChatError && error.kind === "conflict") await this.refresh(id);
        throw error;
      });
      const gone = new Set([...local, ...stored.ids]);
      if (!conversation.temporary) await options.onErase?.([...gone]);
      // Another device may have brought it back already.
      for (const one of gone) if (records.isThere(one)) gone.delete(one);
      // They hold what earlier messages said.
      for (const [replyId, { messages }] of wishes) if (messages.some((message) => gone.has(message.id))) wishes.delete(replyId);
      const isEmpty = !stored.others && find(id)?.messages.every((message) => message.erased || gone.has(message.id));
      if (isEmpty && conversation.temporary) return drop([id]);
      for (const { id: compactionId, status, run } of find(id)?.compactions ?? []) {
        if (status !== "streaming") continue;
        const follower = followers.get(compactionId);
        if (follower) close(follower);
        // The service itself stops the one of a chat it stores.
        if (conversation.temporary) void cancel(run.id);
      }
      change(id, (current) => {
        const next = eraseFrom(current, gone);
        // An automatic title is made from the first question and its replies. Whoever deletes another version of it keeps the title.
        const about = firstQuestion(conversation);
        if (current.renamed || !conversation.messages.some((message) => gone.has(message.id) && about && [message.id, message.parentId].includes(about.id))) return next;
        const question = firstQuestion(next);
        return { ...next, title: question ? firstLine(question) : NO_TITLE };
      });
      save(id);
      if (isEmpty) await this.bin(id);
    },

    /** Opens a new chat that starts with a copy of this one, as it is shown, up to a reply. */
    branch(replyId: string, title: string) {
      const id = state().selectedId;
      const conversation = find(id);
      const path = conversation ? activePath(conversation) : [];
      const at = path.findIndex((message) => message.id === replyId);
      if (!conversation || conversation.temporary || conversation.behind || at < 0 || streaming(id)) return;
      let parentId: string | null = null;
      const copies = new Map<string, string>();
      const messages = path.slice(0, at + 1).filter(({ erased }) => !erased).map((message) => {
        // Images are kept by their id, and each chat has its own.
        const parts = message.parts.map((part) => part.type === "image" ? { ...part, id: newId() } : withoutFile(part));
        const copy = { ...message, id: newId(), parentId, parts };
        copies.set(message.id, (parentId = copy.id));
        return copy;
      });
      const compactions = (conversation.compactions ?? []).filter((compaction) => isUsable(compaction) && copies.has(compaction.parentId!))
        .map((compaction) => ({ ...compaction, id: newId(), parentId: copies.get(compaction.parentId!)! }));
      const next = { ...empty({ project: conversation.project }), title, messages, compactions, computer: conversation.computer, thinking: conversation.thinking, names: conversation.names };
      show([next, ...state().conversations], next.id);
      save(next.id);
      renewDates();
    },

    /** Shows the version `step` places after (or, negative, before) this one. */
    switchVersion(messageId: string, step: number) {
      const id = state().selectedId;
      const conversation = find(id);
      const message = messageOf(id, messageId);
      if (!conversation || !message || streaming(id)) return;
      const versions = versionsOf(conversation, message);
      const target = versions[versions.indexOf(message) + step];
      if (!target) return;
      change(id, (current) => choose(current, target));
      save(id);
    },

    /** Shows a message wherever it is among the versions. */
    async reveal(id: string, messageId: string) {
      await read(id);
      if (!messageOf(id, messageId) || streaming(id)) return;
      change(id, (conversation) => reveal(conversation, messageId));
      save(id);
    },

    /** Resolves when everything changed so far is saved. */
    saved: records.saved,

    /** Whether something the user changed is not stored yet, apart from messages. */
    waits: records.waits,

    /** Closes the streams. The runs go on, and `load` follows them again. */
    dispose() {
      lifetime.abort();
      proof.abandon();
      for (const { abort, wake } of followers.values()) {
        abort.abort();
        wake();
      }
      followers.clear();
    },
  };
}

const NO_TITLE = "New chat";
/** The oldest question that is left. */
const firstQuestion = ({ messages }: Conversation) => messages.reduce<UserMessage | undefined>((first, message) =>
  message.role === "user" && !message.erased && !(first && first.createdAt <= message.createdAt) ? message : first, undefined);
/** So many chats are read at a time, for a search or an export of all. */
const AT_ONCE = 200;
/** So many imported chats come into the list at a time. */
const LISTED = 50;
/** Chats of a file that are stored at the same time: the service works on so many requests of a person. What the person does meanwhile takes its turn. */
const LANES = 3;

export function draftParts({ text, attachments = [] }: Draft): MessagePart[] {
  const trimmed = text.trim();
  return trimmed ? [...attachments, { type: "text", text: trimmed }] : [...attachments];
}

function firstLine(message: UserMessage): string {
  const passages = passagesOf(textOf(message));
  const { text = "" } = passages.find(({ quote }) => !quote) ?? passages[0] ?? {};
  return cutTitle(text.trim().split("\n", 1)[0]!) || attachmentsOf(message)[0]?.name || NO_TITLE;
}
