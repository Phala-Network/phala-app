// Conversations and the runs that answer in them. No UI, storage or platform code.
import { dateFits } from "./auto-delete";
import { type AskingOptions, createAsking } from "./asking";
import { isUsable } from "./compaction";
import { createProof } from "./proof";
import { passagesOf } from "./quote";
import { createRecords } from "./records";
import { cutTitle } from "./reply";
import { planText, plannedFor, workIn } from "./research";
import { createRuns, type RunsOptions } from "./runs";
import { createState, type NewChat } from "./state";
import { BIN, type ChatStorage, type HeadChange } from "./storage";
import { activePath, append, attachmentsOf, choose, eraseFrom, reveal, textOf, versionsOf, withFollowing, withoutFile } from "./tree";
import {
  ChatError, type Attachment, type ChatErrorKind, type ChatState, type ChatTransport, type Conversation,
  type Message, type MessagePart, type Project, type ProjectFile, type UserMessage, type WholeProject,
} from "./types";

interface EngineOptions extends Pick<RunsOptions, "device" | "onReply" | "onAnswered" | "awaited" | "schedule">, Pick<AskingOptions, "contextLength" | "searches" | "readsLinks" | "computerFor" | "originalOf" | "thinking" | "limit" | "nameOf"> {
  transport: ChatTransport;
  storage: ChatStorage;
  /** The account's id at the service, under which the settings are stored. */
  account: string;
  /** The addresses in a text that models may have opened, now that the user sends it. */
  linksToOpen?: (text: string) => readonly string[];
  /** Whether this model can do a research now. */
  researches?: (model: string) => boolean;
  /** Called with each new state; states are never changed in place. */
  onChange: (state: ChatState) => void;
  /** Called once a message the user sent is stored in its chat. */
  onStored?: (messageId: string) => void;
  /** Called once chats were deleted for good, here or on another device. */
  onGone?: (chats: readonly string[]) => void;
  /** Called when the user deletes messages for good, and with the last of them their chat. They stay when it rejects. */
  onErase?: (messages: readonly string[], chat?: string) => Promise<void>;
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
  /** A model proposed it. So no address in it is the user's own word. */
  suggested?: true;
}

/** Where the device notes the runs that the user stopped and the service has not confirmed. */
export const STOPS = "chat.stop.";

/** The service writes every 100 ms while a run is followed, and an older one at least every 15 seconds: this is three times in a row that nothing came. */
const SILENCE = 45_000;

/** The text of a file is there only when it is new. */
export type ProjectDraft = Pick<Project, "name" | "instructions"> & { files: readonly (ProjectFile & { text?: string })[] };

export type ChatEngine = ReturnType<typeof createChatEngine>;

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
    device: options.device, onReply: options.onReply, onAnswered: options.onAnswered, awaited: options.awaited, schedule: options.schedule,
    filesFor: (conversation) => asking.filesFor(conversation),
    prepareComputer: (...question) => asking.prepareComputer(...question),
    computerNow: (id, model) => asking.computerNow(id, model),
    onLost: () => { doubtSettings(); void hearSettings(); },
    remember: (id, replyId) => asking.remember(id, replyId),
    goOn: (id, compaction) => asking.goOn(id, compaction),
    makeRoom: (id, reply) => asking.makeRoom(id, reply),
  });
  const { followers, cancelling, follow, close, noteEnd, reconnect, cancel, stopping, stop, discard } = runs;
  const asking = createAsking({
    transport, chats, records, now, newId, answered, follow, reconnect, makeComputer: () => void makeComputer(),
    contextLength: options.contextLength, searches: options.searches, readsLinks: options.readsLinks, computerFor: options.computerFor, originalOf: options.originalOf, thinking: options.thinking, limit: options.limit, nameOf: options.nameOf,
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
  const makeComputer = () => records.makeComputer().then(() => publish({ ...state(), ...computerNow() }), () => {});

  const load = async () => {
    doubtSettings();
    publish({ ...state(), history: { ...state().history, state: "loading", unreadable: 0 } });
    // First, so that none of these runs is followed.
    const stops = await options.device.keys().catch(() => []);
    for (const key of stops) if (key.startsWith(stopKey)) void cancel(key.slice(stopKey.length));
    try {
      const { conversations, projects, unfinished, settings, settingsUnreadable, unreadable } = await records.load();
      // A chat started meanwhile stays.
      const known = new Set(state().conversations.map(({ id }) => id));
      publish({
        ...state(), settings, projects, ...computerNow(), history: { ...state().history, state: "ready", unreadable, settingsUnreadable, behind: Boolean(storage.changes) || undefined },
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
    const { added, projects, gone, settings, settingsUnreadable } = await records.take(changes);
    const isListed = ({ id }: { id: string }) => Boolean(find(id));
    const goneHere = state().conversations.filter(({ id }) => gone.includes(id)).map(({ id }) => id);
    if (goneHere.length) drop(goneHere);
    publish({
      ...state(), settings: settings ?? state().settings, ...computerNow(), history: settings || settingsUnreadable ? { ...state().history, settingsUnreadable } : state().history,
      conversations: [...state().conversations, ...added.filter((conversation) => !isListed(conversation))],
      projects: [...state().projects.filter(({ id }) => !gone.includes(id) && !projects.some((project) => project.id === id)), ...projects],
    });
    const { selectedId } = state();
    if (find(selectedId)?.body) void read(selectedId);
    else if (changes.some(({ chat }) => chat === selectedId)) goOnWith(selectedId);
  };

  /** Another device may have changed the setting, or written while it did not know of the change. What fails is done at the next start. */
  const renewDates = () => {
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

  type Found = Awaited<ReturnType<typeof records.messages>> | undefined;
  /** The chat with what was read of it, if it could be read. */
  const withFound = (conversation: Conversation, found: Found): Conversation => {
    const { messages, compactions } = found?.get(conversation.id) ?? {};
    return messages ? { ...conversation, body: undefined, compactions, messages: messages.map((message) =>
      message.role === "assistant" && cancelling.has(message.run.id) && message.run.state === "open" ? stopping(message) : message) } : { ...conversation, body: "failed" };
  };
  /** Reads a chat that is opened. What this device has of it shows at once, and what is newer comes into its place. */
  const readShown = (id: string) => {
    if (!storage.changes || find(id)?.body !== "absent" || reading.has(id)) return void read(id);
    const task = (async () => {
      const found = await records.messages([id], true).catch(() => undefined);
      if (!found?.get(id)?.messages.length) {
        reading.delete(id);
        return read(id);
      }
      change(id, (conversation) => ({ ...withFound(conversation, found), behind: true }));
      // Without a connection these have to do. What fails is what cannot be read.
      const whole = await records.catchUp(id).then(() => true, () => false);
      reading.delete(id);
      change(id, ({ behind: _, ...conversation }) => whole ? conversation : { ...conversation, messages: [], compactions: undefined, body: "failed" });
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
  /** Forgets chats here, and ends what goes on in them. */
  const drop = (ids: readonly string[]) => {
    ids.forEach(discard);
    const rest = state().conversations.filter(({ id }) => !ids.includes(id));
    const next = ids.includes(state().selectedId) ? empty() : undefined;
    publish({ ...state(), conversations: next ? [next, ...rest] : rest, selectedId: next?.id ?? state().selectedId });
    options.onGone?.(ids);
  };
  /** Those of the chats that are stored, or about to be. */
  const kept = (chats: readonly Conversation[]) => chats.filter(({ temporary, body, messages }) => !temporary && (body || messages.length)).map(({ id }) => id);
  /** Lists again those of the chats that could not be deleted. They are read when they are opened. Tells whether none was left. */
  const putBack = (chats: readonly Conversation[], left: ReadonlySet<string> | undefined) => {
    const back = chats.filter(({ id }) => left?.has(id) && !find(id));
    publish({ ...state(), conversations: [...state().conversations, ...back.map((chat): Conversation => ({ ...chat, messages: [], compactions: undefined, body: "absent" }))] });
    return !left;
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

    /** Reads a chat as it is stored now, with what other devices changed. Returns how far, as `ChatStorage.readTo`. */
    async refresh(id: string): Promise<number> {
      const head = (await storage.heads()).find(({ chat }) => chat === id);
      await storage.records([id], () => Infinity);
      // Before the messages are taken over: whatever was deleted up to there is not among them.
      const readTo = await storage.readTo(id);
      if (head) await take([{ chat: id, head }]);
      await read(id);
      return readTo;
    },

    /** Reads what is written in the chats that were not opened yet, the newest first and a part at a time, and tells how many chats are left. Nothing of it stays here. */
    async readTexts(signal: AbortSignal, onRead: (texts: Map<string, Message[]>, left: number) => void) {
      const ids = state().conversations.filter(({ body, binnedUntil }) => body && !binnedUntil).sort((a, b) => b.updatedAt - a.updatedAt).map(({ id }) => id);
      onRead(new Map(), ids.length);
      while (ids.length && !signal.aborted) {
        const texts = await records.texts(ids.splice(0, AT_ONCE));
        if (!signal.aborted) onRead(texts, ids.length);
      }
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
    removeProject(id: string) {
      publish({ ...state(), projects: state().projects.filter((project) => project.id !== id) });
      records.remove(id);
    },

    /** Lets the models of the open chat search the web, or no longer. */
    setSearch(on: boolean) {
      change(state().selectedId, (conversation) => ({ ...conversation, search: on || undefined }));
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

    /** The projects with the texts of their files, for an export. Rejects when one cannot be read. */
    wholeProjects: (): Promise<WholeProject[]> => Promise.all(state().projects.map(async (project) => ({
      ...project, files: await Promise.all(project.files.map(async (file) => ({ ...file, text: await records.projectFile(project.id, file.id) }))),
    }))),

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
            fresh.push({ ...chat, messages: [], body: "absent" });
            onProgress(imported += 1);
            if (fresh.length === LISTED) list();
          });
        }
      };
      await Promise.all(Array.from({ length: LANES }, lane));
      list();
      renewDates();
      return { imported, refused, whole: !over && !waiting.length };
    },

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
    sync: records.sync,

    /** Puts every chat into the bin, those this version cannot read included. Those that could not go there are back in the list. Tells whether all went, at the service too. */
    async binAll() {
      const before = new Set(kept(state().conversations.filter(({ binnedUntil }) => !binnedUntil)));
      const { unreadable } = state().history;
      publish({
        ...state(), history: { ...state().history, unreadable: 0 },
        conversations: state().conversations.map((conversation) => conversation.binnedUntil || conversation.temporary ? conversation : { ...conversation, binnedUntil: now() + BIN }),
      });
      leave();
      const left = await records.binAll([...before]);
      if (left?.size) {
        publish({
          ...state(), history: { ...state().history, unreadable },
          conversations: state().conversations.map((conversation) => left.has(conversation.id) && before.has(conversation.id) ? { ...conversation, binnedUntil: undefined } : conversation),
        });
      }
      return !left;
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

    /** Deletes the chats in the bin for good. Those that could not be deleted are back in it. Tells whether all were, at the service too. */
    async emptyBin() {
      const chats = state().conversations.filter(({ binnedUntil }) => binnedUntil);
      drop(chats.map(({ id }) => id));
      return putBack(chats, await records.emptyBin(kept(chats)));
    },

    /** Deletes a chat for good, from the bin or not. */
    remove(id: string) {
      if (!find(id)) return;
      drop([id]);
      records.remove(id);
    },

    /** Deletes every conversation, those this version cannot read included. Settings stay. Those that could not be deleted are back. Tells whether all were, at the service too. */
    async removeAll() {
      const { conversations: chats, history: { unreadable } } = state();
      for (const { id } of chats) discard(id);
      const next = empty();
      publish({ ...state(), conversations: [next], selectedId: next.id, history: { ...state().history, unreadable: 0 } });
      const left = await records.removeAll(kept(chats));
      if (left?.size) publish({ ...state(), history: { ...state().history, unreadable } });
      return putBack(chats, left);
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

    /** Sends to a conversation, the selected one unless another is named. Returns whether it was accepted. */
    send(draft: Draft, model: string, to = state().selectedId): boolean {
      const conversation = find(to);
      const parts = draftParts(draft);
      if (!conversation || conversation.body || !parts.length || !free(conversation.id)) return false;
      const { id } = conversation;
      const message: UserMessage = {
        role: "user", id: draft.id ?? newId(), parentId: activePath(conversation).at(-1)?.id ?? null, createdAt: now(), parts, links: draft.suggested ? undefined : linksOf(draft.text),
        research: draft.research && options.researches?.(model) ? {} : undefined,
      };
      change(id, (current) => append({ ...current, title: current.title || firstLine(message) }, message));
      answer(id, message.id, model);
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
    edit(messageId: string, { id: newVersion = newId(), text }: Pick<Draft, "id" | "text">, model: string, id = state().selectedId): boolean {
      const original = messageOf(id, messageId);
      if (original?.role !== "user") return false;
      const parts = draftParts({ text, attachments: attachmentsOf(original) });
      if (!parts.length || !free(id)) return false;
      const message: UserMessage = { ...original, id: newVersion, createdAt: now(), undated: undefined, parts, links: linksOf(text),
        // The steps are those of the old text. With another one it is a message like any other.
        research: original.research?.steps ? undefined : original.research };
      change(id, (current) => append(current, message));
      answer(id, message.id, model);
      return true;
    },

    /**
     * Deletes a message for good, with all that follow it if asked, in every
     * version. With nothing left the chat goes too. Rejects when it could not be done.
     */
    async erase(messageId: string, following: boolean) {
      const id = state().selectedId;
      const conversation = find(id);
      if (!conversation || !messageOf(id, messageId)) return;
      if (streaming(id)) throw new ChatError("busy", "A reply is being written.");
      const local = following ? withFollowing(conversation.messages, messageId).map((message) => message.id) : [messageId];
      const stored = conversation.temporary ? { ids: [], others: false } : await records.erase(id, messageId, following);
      const gone = new Set([...local, ...stored.ids]);
      const last = !stored.others && find(id)?.messages.every((message) => message.erased || gone.has(message.id));
      if (!conversation.temporary) await options.onErase?.([...gone], last ? id : undefined);
      // They hold what earlier messages said.
      for (const [replyId, { messages }] of wishes) if (messages.some((message) => gone.has(message.id))) wishes.delete(replyId);
      if (!stored.others && find(id)?.messages.every((message) => message.erased || gone.has(message.id))) {
        drop([id]);
        if (!conversation.temporary) records.remove(id);
        return;
      }
      for (const { id: compactionId, status, run } of find(id)?.compactions ?? []) {
        if (status !== "streaming") continue;
        const follower = followers.get(compactionId);
        if (follower) close(follower);
        // The service itself stops the one of a chat it stores.
        if (conversation.temporary) void cancel(run.id);
      }
      change(id, (current) => {
        const next = eraseFrom(current, gone);
        // An automatic title is made from how the chat began.
        const first = (messageId: string | null) => messageId === null || conversation.messages.some((message) => message.id === messageId && message.parentId === null);
        if (current.renamed || !conversation.messages.some((message) => gone.has(message.id) && first(message.parentId))) return next;
        const question = activePath(next).find((message) => message.role === "user" && !message.erased);
        return { ...next, title: question?.role === "user" ? firstLine(question) : NO_TITLE };
      });
      save(id);
    },

    /** Opens a new chat that starts with a copy of this one, as it is shown, up to a reply. */
    branch(replyId: string, title: string) {
      const id = state().selectedId;
      const conversation = find(id);
      const path = conversation ? activePath(conversation) : [];
      const at = path.findIndex((message) => message.id === replyId);
      if (!conversation || conversation.temporary || at < 0 || streaming(id)) return;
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
      const next = { ...empty({ project: conversation.project }), title, messages, compactions, thinking: conversation.thinking, names: conversation.names };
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
/** So many chats are read at a time, for a search or an export of all. */
const AT_ONCE = 200;
/** So many imported chats come into the list at a time. */
const LISTED = 50;
/** Chats of a file that are stored at the same time: the service works on so many requests of a person. What the person does meanwhile takes its turn. */
const LANES = 3;

function draftParts({ text, attachments = [] }: Draft): MessagePart[] {
  const trimmed = text.trim();
  return trimmed ? [...attachments, { type: "text", text: trimmed }] : [...attachments];
}

function firstLine(message: UserMessage): string {
  const passages = passagesOf(textOf(message));
  const { text = "" } = passages.find(({ quote }) => !quote) ?? passages[0] ?? {};
  return cutTitle(text.trim().split("\n", 1)[0]!) || attachmentsOf(message)[0]?.name || NO_TITLE;
}
