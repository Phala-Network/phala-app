import { batch, cleanup, computed, effect, lifecycle, network, signal, untracked } from "nsh";
import type { FolderCleanup, NativeFolders, Trusted } from "./engine/folder-read";
import { folderMover } from "./package/folder-move";
import { folderEditor } from "./package/folder-edit";
import { folderWriter } from "./package/folder-create";
import { folderChoice, folderEngine } from "./package/folder-read";
import { usesComputer } from "./package/computer";
import { editsDocuments } from "./package/documents";
import { createBeside, documentDraft } from "./package/documents-ui";
import { createDictations, type Speech } from "./dictation";
import { type AllDone, type Asked, createChatEngine, type ChatEngine } from "./engine/engine";
import { isRefused, type Link, linksIn, mayHoldSecret } from "./engine/links";
import type { OldChats } from "./engine/import-redpill";
import type { Moved } from "./engine/move";
import { LEAST_CONTEXT } from "./engine/research";
import type { ChatStorage, KeyValues } from "./engine/storage";
import { allowsComputer } from "./engine/state";
import { activePath } from "./engine/tree";
import type { PhoneUser } from "./AppLock";
import { originalOf, type ShrinkPicture, type TakePhoto } from "./attachments";
import { createPush, type PushDevice } from "./push";
import { noticeReply, noticesOn, noticesWanted } from "./reply-notice";
import type { ReadPdf } from "./documents/document";
import type { DrawPdf } from "./documents/pdf-pages";
import type { AskWindow } from "./AskWindow";
import { downloadFile, type SaveFile } from "./save-file";
import type { Shares } from "./service/shares";
import { createSharedLinks } from "./share/links";
import { changedFiles, isFolderStep, movedFiles } from "./reply-parts";
import { createReadAloud, type Voices } from "./read-aloud";
import { createUnsent, type ErasedNews, NEW } from "./unsent";
import { type Attachment, ChatError, type ChatModel, type ChatState, type ChatTransport, type Conversation, type Features, type Message, type WholeProject } from "./engine/types";
import { t } from "./i18n";
import { defaultModel } from "./models";
import { createThinking, startThinking } from "./thinking";
import { notify } from "../ui/Notifications";

/** What a platform does for the chat. What it cannot do, the app does not offer. */
export interface ChatHost {
  folders?: NativeFolders;
  /** Saves a file where the user chooses. */
  saveFile?: SaveFile;
  /** Copies what no clipboard history may keep. Without it the text is copied as any other. */
  copySecret?: (text: string) => Promise<void>;
  /** Opens the system's share menu with a link. Without it there is none. Closing the menu is no error. */
  shareLink?: (link: string) => Promise<void>;
  readPdf?: ReadPdf;
  /** Without it a PDF is shown as its text. */
  drawPdf?: DrawPdf;
  shrinkPicture?: ShrinkPicture;
  /** Without it there is no camera to use. An error with the code `EACCES` says that the user does not allow it. */
  takePhoto?: TakePhoto;
  /** Lets the user lock the app. */
  lock?: PhoneUser;
  /** Hands over what another app shares. What comes before anybody listens waits. Returns how to stop. */
  incoming?: (receive: (shared: { text?: string; files: readonly File[] }) => void) => () => void;
  /** Without it there is no dictation. */
  speech?: Speech;
  /** A small window that takes a question from anywhere. */
  askWindow?: AskWindow;
  /** Without it nothing is read aloud. */
  voices?: Voices;
  /** Without it this device is told of no reply while Phala is closed. */
  push?: PushDevice;
  /**
   * Opens this device's encrypted storage for an account, for what the service
   * does not get, such as drafts. Called once at each start of the chat.
   *
   * - Return `sealedStorage(plainStorage(values, `${account}.`), key)`. It does
   *   all the sealing; the platform supplies `key` and `values`. Where native code
   *   seals each value itself, as on the desktop, `plainStorage` over that is enough.
   * - `key`: AES-256-GCM, random, one for each account, imported as not
   *   extractable. Its bytes rest only in the system's key store, bound to this
   *   device: not synced and in no backup. The first call makes it; calls at the
   *   same time, from two windows too, get the same one.
   * - `values`: files private to the app, out of backups, without a small limit,
   *   as they hold pictures. `setItem` replaces a value whole or not at all, and
   *   resolves once it would survive the app being killed.
   * - Make a new key only when the key store says that there is none. When it is
   *   locked, refuses or fails, reject. Never replace a key that may still be
   *   there, and never keep one anywhere else.
   * - When there are values and the store says that their key is gone, reject with
   *   `KeyLost`. The settings then offer to delete them and start over. Nothing
   *   does so by itself: the key may be in a key store that is not in use now.
   * - After a rejection, or without this function, drafts and queued messages
   *   last until the app closes and nothing is written. The app says so by itself.
   * - Log neither key nor values.
   */
  openDevice?: (account: string) => Promise<ChatStorage>;
  /** Asks before the page closes, for as long as it is `unsafe`. */
  guardClose?: (unsafe: () => boolean) => void;
  /** Where the app can be open in several tabs. */
  tabs?: ErasedNews;
}

/** How long a message with links waits for the settings when the app has just opened. */
const LINKS_WAIT = 5_000;

interface ChatStoreOptions {
  transport: ChatTransport;
  storage: ChatStorage;
  shares?: Shares;
  /** The account's id at the service. */
  account: string;
  /** The account of the sign-in, if that is another name. */
  signedIn?: string;
  /** This device's own storage. It holds no content. */
  device: KeyValues;
  /** The model chosen last, for a new chat. */
  model?: string;
  onModelChange?: (id: string) => void;
  /** The chat to open first, once the saved ones are read. */
  selected?: string;
  /** Whether the device has a connection. */
  online?: () => boolean;
  host?: ChatHost;
}

export type ChatStore = ReturnType<typeof createChatStore>;

/** The engine as signals, for one mounted page. */
/** What decides which tools a message may use, beside its chat. */
export interface Asks { model: string; /** It asks for the plan of a research. */ research: boolean }

/** What the folders of the open chat are to its next message. The first six say why none can be used. */
export type FolderUse = "unavailable" | "noKeyStore" | "lostKey" | "temporary" | "otherModel" | "research" | "offline" | "gone" | "on";

export type ComputerUse = "on" | "preparing" | "offline" | "off" | "temporary" | "otherModel" | "settings" | "unavailable" | "research";

export function createChatStore(options: ChatStoreOptions) {
  const online = computed(options.online ?? (() => network().online));
  let publish = (_state: ChatState) => {};
  /** The chats that the service just told of. */
  const changed = signal<readonly string[]>([]);
  /** The last look for changes got no answer, though the channel is open. */
  const lost = signal(false);
  const { changes } = options.storage;
  const storage: ChatStorage = changes ? { ...options.storage, changes: async () => {
    const news = await changes().catch((error) => { lost.set(true); throw error; });
    lost.set(false);
    changed.set(news.changes.map(({ chat }) => chat));
    return news;
  } } : options.storage;
  const lifetime = new AbortController();
  const folderCleanup: FolderCleanup = new Set();
  const editing = options.host?.folders && folderEditor?.(options.signedIn ?? options.account, options.host.folders,
    () => untracked(() => Boolean(features()?.folder?.includes("folder-edit"))));
  const moving = editing && folderMover?.(() => untracked(() => Boolean(features()?.folder?.includes("folder-move"))));
  const writing = options.host?.folders && folderWriter?.(options.signedIn ?? options.account, options.host.folders,
    () => untracked(() => Boolean(features()?.folder?.includes("folder-read") && features()?.folder?.includes("folder-create"))), folderCleanup, editing, moving);
  const folders = options.host?.folders && folderEngine?.(options.signedIn ?? options.account, options.host.folders, options.transport,
    (model) => untracked(() => readsFolders(model)), options.host.readPdf, () => connecting, lifetime.signal, writing, folderCleanup);
  const readsFolders = (model?: string) => Boolean(features()?.folder?.includes("folder-read") && (!model || takesTools(model)));
  /** The features were asked for, whatever came of it. */
  const heard = signal(false);
  const choice = folders && folderChoice?.(folders, options.signedIn ?? options.account, options.device, (model) => features() || heard() ? readsFolders(model) : undefined);
  const engine: ChatEngine = createChatEngine({
    // What is asked again while nobody can say which folders the chat has is refused, and may be tried once they are read.
    folders: folders && choice && { ...folders, prepare: async (chat, turn, temporary, wanted) => {
      if (untracked(() => choice.known(chat, wanted ?? []))) return folders.prepare(chat, turn, temporary, wanted);
      await choice.refresh().catch(() => {});
      throw new ChatError("folderUnavailable", "The folders of this chat were not read.");
    } },
    transport: {
      ...options.transport,
      start: startThinking(options.transport.start, (model, level) => thinking.canHave(model, level), () => notify(t("thinking.unset"), "passing")),
    },
    storage,
    account: options.account,
    device: options.device,
    contextLength: (model) => untracked(() => models().find(({ id }) => id === model)?.contextLength),
    onChange: (state) => publish(state),
    searches: (model) => untracked(() => searches(model)),
    editsDocuments: () => untracked(() => Boolean(features()?.documents)),
    readsLinks: (model) => untracked(() => readsLinks(model)),
    researches: (model) => untracked(() => researches(model)),
    linksToOpen: (text) => untracked(() => {
      if (!state().settings.links || !features()?.search?.links) return [];
      return linksIn(text).flatMap((found) => {
        if (isRefused(found.link)) return [];
        if (!isUnsure(found)) return found.link;
        const decided = decidedLinks.get(found.link);
        // It was said of this message. The next one with the address is asked about again.
        decidedLinks.delete(found.link);
        return decided || [];
      });
    }),
    computerFor: (model) => untracked(() => takesTools(model) ? features()?.workspace : undefined),
    originalOf,
    nameOf: (model) => untracked(() => models().find(({ id }) => id === model)?.name),
    thinking: (model, chat) => untracked(() => thinking.wanted(chat, model)),
    limit: () => untracked(() => { const most = features()?.limit; return most && { seconds: most.maxSeconds, bytes: most.maxBytes }; }),
    onStored: (messageId) => unsent.noteStored(messageId),
    // What was written for them and not sent waits as long as they can come back.
    onGone: (chats) => {
      void unsent.leave(chats);
      if (chats.length) for (const clean of folderCleanup) {
        void clean(chats).catch(() => notify(t("error.folderUnavailable"), "neutral"));
      }
    },
    onBack: () => notify(t("delete.changed"), "neutral"),
    onErase: (messages) => unsent.erase(messages),
    // Where the service may tell of it, nothing here does.
    onReply: (id, whole) => void push.mayTell().then((may) => untracked(() => { if (!may) noticeReply(id, whole); })),
    awaited: (id) => untracked(() => noticesOn() && !push.active() || unsent.waiting(id) || Boolean(folders?.selected(id).length)),
    // Text that arrives within one frame renders once.
    schedule: (apply) => void requestAnimationFrame(apply),
  });
  const state = signal(engine.state());
  publish = state.set;

  const models = signal<readonly ChatModel[]>([]);
  /** Unset until the service has said it. */
  const features = signal<Features | undefined>(undefined);
  /** The service does not take the sign-in any more. */
  const expired = signal(false);
  const push = createPush({ device: options.host?.push, account: options.signedIn ?? options.account, vault: options.account, transport: options.transport, features, on: noticesWanted });
  const links = createSharedLinks(options.shares, () => features()?.shares);
  cleanup(() => {
    lifetime.abort();
    engine.dispose();
    void unsent.flush();
  });

  const askFeatures = async () => {
    // A message may wait for it.
    const answer = await options.transport.features(AbortSignal.timeout(10_000)).catch(() => undefined);
    if (lifetime.signal.aborted) return;
    if (!answer) return void heard.set(true);
    const folder = folders && answer.folder?.includes("folder-read") ? ["folder-read"] : undefined;
    if (folder && writing && answer.folder?.includes("folder-create")) {
      folder.push("folder-create");
      if (editing && answer.folder.includes("folder-edit")) {
        folder.push("folder-edit");
        if (moving && answer.folder.includes("folder-move")) folder.push("folder-move");
      }
    }
    features.set({ ...answer, folder, documents: editsDocuments ? answer.documents : undefined, workspace: usesComputer ? answer.workspace : undefined });
    if (choice) await choice.refresh().catch(() => {});
    // Known in time for the question before a chat goes.
    if (answer.shares) void links.refresh().catch(() => {});
  };
  /** How many times the models are being read now. */
  const listings = signal(0);
  /** Proves the channel, then reads the models over it. */
  const connect = (again = true) => connecting = connectNow(again);
  let connecting = Promise.resolve();
  const connectNow = async (again: boolean) => {
    await engine.verify(again);
    if (engine.state().channel.state !== "verified") return;
    listings.update((count) => count + 1);
    try {
      const [listed] = await Promise.all([options.transport.listModels(lifetime.signal), askFeatures()]);
      batch(() => { models.set(listed); expired.set(false); });
    } catch (error) {
      expired.set(error instanceof ChatError && error.kind === "unauthorized");
      // The picker keeps what it had; checking again reads them again.
    } finally {
      listings.update((count) => count - 1);
    }
  };
  const loaded = engine.load();
  // At the start, and when the connection comes back. Only at the start the proof counts that opened the chats.
  let again = false;
  effect(() => {
    if (!online()) {
      again = true;
      untracked(engine.disconnected);
      return;
    }
    untracked(() => {
      if (engine.state().channel.state === "verified") engine.reconnect();
      else void connect(again);
      again = true;
    });
  });

  /** The windows that show it and can be seen. */
  const seen = signal(0);
  const watch = () => effect(() => {
    if (lifecycle() === "background") return;
    untracked(() => seen.update((count) => count + 1));
    return () => untracked(() => seen.update((count) => count - 1));
  });
  watch();
  effect(() => engine.rest(!seen()));

  const selected = computed(() => state().conversations.find(({ id }) => id === state().selectedId)!);
  const messages = computed(() => activePath(selected()));

  /** The folders of the open chat. */
  const foldersOn = (): readonly Trusted[] => unsent.folders().flatMap((id) => folders?.trusted().find((folder) => folder.id === id) ?? []);
  /** Whether what is sent in a chat now can have the folders that stand there. */
  const foldersGo = (chat = selected()) => {
    if (!choice) return true;
    const ids = unsent.folders(chat.id);
    return choice.known(chat.id, ids) && (!ids.length || (!(unsent.draft(chat.id).research && researches(modelOf(chat))) && choice.given(ids, ids, modelIn(chat)?.id) !== false));
  };
  const usedFolder = () => {
    const last = messages().at(-1);
    return last?.role === "assistant" && (last.parts.some(isFolderStep) || last.error?.kind === "folderKeyLost" || last.error?.kind === "folderNoKeyStore");
  };
  // They may have been moved while the user was elsewhere.
  if (choice) effect(() => { if (lifecycle() === "active") untracked(() => void choice.refresh().catch(() => {})); });

  const projects = computed(() => [...state().projects].sort((a, b) => a.createdAt - b.createdAt));
  const project = computed(() => projects().find(({ id }) => id === selected().project));

  // A conversation keeps its model. A new one starts with the last choice.
  const preferred = signal(options.model ?? "");
  const picked = signal<Readonly<Record<string, string>>>({});
  const newModel = computed(() => {
    const listed = models();
    return listed.some(({ id }) => id === preferred()) ? preferred() : defaultModel(listed);
  });
  const modelOf = (chat: Conversation) => {
    const own = picked()[chat.id];
    if (own) return own;
    const last = activePath(chat).findLast((message) => message.role === "assistant" && !message.erased);
    if (last?.role !== "assistant") return newModel();
    // The model of an imported chat is another service's.
    return chat.imported && !models().some(({ id }) => id === last.model) ? newModel() : last.model;
  };
  const model = computed(() => modelOf(selected()));
  /** The one a chat goes on with, while the service has it. */
  const modelIn = (chat: Conversation) => models().find(({ id }) => id === modelOf(chat));
  const selectedModel = computed(() => modelIn(selected()));

  const conversationOf = (id: string) => state().conversations.find((conversation) => conversation.id === id);
  const open = () => online() && state().channel.state === "verified";
  /** Whether this model can search the web, and the service does it. */
  const takesTools = (id: string) => Boolean(models().find((listed) => listed.id === id)?.takesTools);
  const searches = (id: string) => Boolean(features()?.search) && takesTools(id);
  /** Whether it can do a research, which takes more room than other work. */
  const researches = (id: string) => Boolean(features()?.research) && takesTools(id) && (models().find((listed) => listed.id === id)?.contextLength ?? 0) >= LEAST_CONTEXT;
  /** Whether it can read the pages that the user links, and may. */
  const readsLinks = (id: string) => Boolean(features()?.search?.links && state().settings.links) && takesTools(id);
  /** Whether the user is to see the address before it leaves. */
  const isUnsure = ({ link, longer }: Link) => Boolean(longer) || mayHoldSecret(link);
  /** What the user said of addresses in the message that is about to go: the one to open, or none. Forgotten with the page: then such a one stays closed. */
  const decidedLinks = new Map<string, string | false>();
  /** Whether a message waited long enough for what is not known yet. */
  let linksGivenUp = false;
  /** The addresses of a text that the user is to be asked about before it goes. */
  const linksToAsk = (text: string): Link[] => {
    const { links } = state().settings;
    // An answer that could not be kept would be asked for each time.
    if (links === false || !features()?.search?.links || !takesTools(model()) || state().history.state !== "ready" || state().history.settingsUnreadable) return [];
    return linksIn(text).filter((found) => !isRefused(found.link) && (links === undefined || (isUnsure(found) && !decidedLinks.has(found.link))));
  };
  /** Whether the service offers the computer and the user allows it. */
  const mayCompute = computed(() => Boolean(features()?.workspace) && allowsComputer(state()));
  // Ahead of the first question, which waits for it only briefly.
  effect(() => { if (mayCompute()) untracked(() => void engine.makeComputer()); });

  const thinking = createThinking({ models, offered: () => features() && Boolean(features()!.reasoning), ask: askFeatures, device: options.device });

  /** Opened once for all that is kept there. */
  const device = options.host?.openDevice?.(options.account) ?? Promise.resolve(undefined);
  /** Without a connection, what the service offered last. */
  const offeredBefore = signal(false);
  const offeredKey = `chat.documents.${options.account}`;
  if (editsDocuments) void options.device.getItem(offeredKey).then((value) => offeredBefore.set(Boolean(value)), () => {});
  effect(() => { const now = features(); if (editsDocuments && now) void (now.documents ? options.device.setItem(offeredKey, "1") : options.device.removeItem(offeredKey)).catch(() => {}); });
  const offered = () => { const now = features(); return now ? Boolean(now.documents) : offeredBefore(); };
  const beside = createBeside({ service: engine.documents, storage, device, changed, chat: selected, offered, confirmed: () => Boolean(features()?.documents), reachable: () => open() && !lost() });
  options.host?.guardClose?.(beside.unsafe);

  const folderEdits = () => Boolean(features()?.folder?.includes("folder-edit"));
  const folderMoves = () => Boolean(moving) && Boolean(features()?.folder?.includes("folder-move"));

  const unsent = createUnsent({
    engine, state, loaded, storage: options.storage, signal: lifetime.signal,
    open,
    modelFor: (id) => { const chat = conversationOf(id); return chat && modelIn(chat)?.id; },
    takes: (id, attachments) => { const chat = conversationOf(id); return !chat || Boolean(chat.body) || !unreadableIn(chat, attachments); },
    onLeft: () => notify(t("queue.left"), "neutral"),
    onHeld: () => notify(t("composer.unsent"), "neutral"),
    onUnkept: () => notify(t("drafts.unkept"), "danger"),
    device, folders: choice,
    tabs: options.host?.tabs,
    onForget: (chats) => dictations.forget(chats),
  });
  const rewind = editing?.attach(engine, unsent, lifetime.signal);
  if (rewind) {
    // Whoever has no changes of files is told nothing of them.
    const unavailable = async () => { await connecting?.catch(() => {}); if (folderEdits() && !lifetime.signal.aborted) notify(t("error.folderUnavailable"), "neutral"); };
    void loaded.then(rewind.recover).catch(unavailable);
    // What the lost connection held up.
    effect(() => { if (open()) untracked(() => void editing?.retry(true)?.catch(() => {})); });
    // A folder that is away is known at once, so that the next message is told of it as ever.
    effect(() => { if (rewind.paused().size) untracked(() => void folders?.reread().catch(() => {})); });
    let away = false;
    effect(() => {
      const active = lifecycle() === "active";
      if (active && away) void loaded.then(() => editing?.retry(true)).catch(unavailable);
      away = !active;
    });
  }
  effect(() => {
    if (lifecycle() === "background") void unsent.flush();
    else void unsent.back();
  });

  /** Whether the user wrote something or asked for a new chat since the app opened. That stays in view, and not the chat from before. */
  const begun = () => Boolean(state().created) || unsent.written();
  const decided = signal(!options.selected);
  /** Whether the chat from before is still to open: nothing else is shown until then, as what is written would not be for that chat. */
  const opening = computed(() => !decided() && !begun() && !messages().length && !selected().body);
  effect(() => {
    const { state: read, behind } = state().history;
    const there = state().conversations.some(({ id }) => id === options.selected);
    // One that this device does not know may come from the service.
    if (decided() || read === "loading" || (read === "ready" && !there && behind)) return;
    untracked(() => batch(() => {
      if (opening()) engine.select(options.selected!);
      decided.set(true);
    }));
  });

  const dictations = createDictations({
    speech: options.host?.speech,
    language: () => t("language.tag"),
    model: () => open() ? features()?.transcription?.model : undefined,
    transcribe: options.transport.transcribe,
    check: options.transport.check,
  });

  const aloud = createReadAloud(options.host?.voices, () => notify(t("aloud.failed"), "passing"));

  // What was written for a temporary chat goes with it.
  let temporary: string | undefined;
  effect(() => {
    const { id } = selected();
    const left = temporary;
    if (left && left !== id) untracked(() => unsent.forget([left]));
    temporary = selected().temporary ? id : undefined;
  });

  const importing = signal<{ count: number; all: number; /** The chats are those of the old app. */ old?: true; stop: () => void } | undefined>(undefined);
  const readyIn = (chat: Conversation) => open() && !chat.body && !chat.behind && !chat.binnedUntil && Boolean(modelIn(chat));
  const ready = computed(() => readyIn(selected()));
  /** The connection is being proven, or the models are being read. What is sent now waits on this device for that. */
  const proving = () => online() && !selected().binnedUntil && (state().channel.state === "verifying" || (open() && !models().length && listings() > 0));
  /** The rest of a chat is still being read. What is sent to it now waits on this device for that. */
  const readingIn = (chat: Conversation) => open() && !chat.binnedUntil && (chat.body === "absent" || Boolean(!chat.body && chat.behind));
  const unreadableIn = (chat: Conversation, attachments: readonly Attachment[], by = modelOf(chat)) => attachments.some(({ type }) => type === "image") && models().find(({ id }) => id === by)?.acceptsImages === false;

  const { along, documentFits, hold, withDocument } = documentDraft(beside, unsent, selected, modelIn, projects);
  /** `file`: the document that goes along, which is taken at the press of Send and sent as a file of its own. */
  /** With which folders a draft was sent that waits for its files. */
  const waitsWith = new Map<string, string>();
  const sendDraft = (id = selected().id, file = id === selected().id ? along() : null): "sent" | "queued" | "proving" | "waits" | undefined => {
    const chat = conversationOf(id);
    if (editing?.blocked(id) || !chat || chat.binnedUntil || unreadableIn(chat, unsent.draft(id).attachments) || !foldersGo(chat)) return undefined;
    const queues = unsent.writing(id);
    const canGo = readyIn(chat);
    if (!queues && !canGo && !proving() && !readingIn(chat)) return undefined;
    // One that overtook the first message of a new chat would leave that behind.
    const waits = !queues && (!canGo || unsent.going(id));
    if (unsent.draft(id).reading.length) {
      unsent.sendWhenRead(id);
      waitsWith.set(id, unsent.folders(id).join());
      hold(chat, file);
      return "waits";
    }
    return withDocument(chat, file, () => {
      const gone = queues ? unsent.enqueueDraft(modelOf(chat), id) && "queued" : waits ? unsent.sendWhenProven(id) && "proving" : unsent.sendDraft(modelOf(chat), id) && "sent";
      // What waits for a folder can still go on.
      if (gone && !rewind?.paused().has(id)) rewind?.forget(id);
      return gone || undefined;
    });
  };
  effect(() => {
    for (const chat of unsent.whole()) untracked(() => {
      unsent.holdBack(chat);
      const file = beside.taken()[chat] ?? null;
      if ((file && !documentFits(file, conversationOf(chat))) || waitsWith.get(chat) !== unsent.folders(chat).join() || !sendDraft(chat, file)) notify(t("composer.unsent"), "neutral");
    });
  });

  /** Does it to all chats, once the service told which those are. `unasked`: it could not, so nothing was done. The others are those of the engine. */
  const toAll = async (task: () => Promise<AllDone>): Promise<AllDone | "unasked"> =>
    await engine.sync() ? task() : "unasked";

  /** What the next message of the open chat asks, unless another one is being written. */
  const asks = (): Asks => ({ model: model(), research: Boolean(unsent.draft().research) && researches(model()) && !selected().temporary });

  return {
    saveFile: options.host?.saveFile ?? downloadFile,
    projects,
    /** That of the open chat. */
    project,
    incoming: options.host?.incoming,
    lock: options.host?.lock,
    askWindow: options.host?.askWindow,
    /** Keeps the chats up to date while the window of the view that calls this can be seen, as the chat's page does for its own. */
    watch,
    engine, loaded, begun, opening, connect, online, expired, models, model, selected, selectedModel, modelIn,
    /** Those of the open chat, and what is just being sent to it. */
    messages: computed((): readonly Message[] => [...messages(), ...unsent.departing(selected().id)]),
    conversations: computed(() => state().conversations.filter(({ temporary, binnedUntil, messages: { length }, body }) => !temporary && !binnedUntil && (body || length))),
    /** The archived chats, the newest first. */
    archived: computed(() => state().conversations.filter(({ archived, binnedUntil }) => archived && !binnedUntil).sort((a, b) => b.updatedAt - a.updatedAt)),
    /** The chats in the bin, the last one put there first. */
    bin: computed(() => state().conversations.filter(({ binnedUntil }) => binnedUntil).sort((a, b) => b.binnedUntil! - a.binnedUntil!)),
    channel: () => state().channel,
    /** Whether the models are being read. */
    listing: () => listings() > 0,
    settings: () => state().settings,
    // Unsubmitted text belongs to this open account, even while its settings are closed.
    memoryDraft: { added: signal(""), editing: signal<string | undefined>(undefined), edited: signal("") },
    /** Whether `settings` are the stored ones. Until then nothing may be written over them. */
    settingsState: (): "loading" | "ready" | "failed" | "unreadable" => {
      const { state: read, settingsUnreadable, behind } = state().history;
      if (read !== "ready") return read;
      // The service may have newer ones, and is about to tell.
      return behind ? "loading" : settingsUnreadable ? "unreadable" : "ready";
    },
    history: () => state().history,
    chooseModel(id: string) {
      batch(() => {
        picked.update((all) => ({ ...all, [selected().id]: id }));
        preferred.set(id);
      });
      options.onModelChange?.(id);
    },
    /** Whether the model of the open chat, or the one named, cannot read them. */
    unreadable: (attachments: readonly Attachment[], by?: string) => unreadableIn(selected(), attachments, by),
    thinking: computed(() => thinking.of(selected(), model())),
    /** For the open chat and its model, and for later chats with that model. */
    chooseThinking(value: string) {
      const level = value === thinking.of(selected(), model())?.usual ? "" : value;
      engine.setThinking(model(), level);
      thinking.note(model(), level);
    },
    copySecret: options.host?.copySecret,
    shareLink: options.host?.shareLink,
    readPdf: options.host?.readPdf,
    drawPdf: options.host?.drawPdf,
    shrinkPicture: options.host?.shrinkPicture,
    takePhoto: options.host?.takePhoto,
    /** The import under way: it goes on when its sheet is closed. */
    importing,
    lastMove: signal<{ old: OldChats; outcome: Moved; settings: string[] }>(),
    /** Saves chats from a file, and tells how many it could and which it could not. */
    async importChats(chats: readonly Conversation[], wholeProjects: readonly WholeProject[]) {
      const stopped = new AbortController();
      const all = chats.length;
      const progress = (count: number) => importing.set({ count, all, stop: () => stopped.abort() });
      progress(0);
      const result = await engine.importChats(chats, wholeProjects, stopped.signal, progress);
      importing.set(undefined);
      return result;
    },
    /** The same for the chats of the old RedPill Chat. An error when it could not begin. */
    async moveChats(old: OldChats, allowed: ReadonlySet<string>): Promise<Moved | ChatError> {
      const stopped = new AbortController();
      const progress = (count: number) => importing.set({ count, all: old.chats.length, old: true, stop: () => stopped.abort() });
      progress(0);
      try {
        return await engine.moveChats(old, allowed, stopped.signal, progress);
      } catch (error) {
        return error instanceof ChatError ? error : new ChatError("network", "Import failed.");
      } finally {
        importing.set(undefined);
      }
    },
    push,
    beside, along, documentFits, unsent,
    folders, rewind, folderEdits, folderMoves,
    /** Whether files of the open chat were moved, or can be. */
    movesFiles: () => folderMoves() || messages().some(movedFiles),
    /** With changes and moves switched off, only where there are some to take back. */
    canRewind: () => Boolean(rewind) && (folderEdits() || messages().some(changedFiles)),
    /** Whether files and the open chat go back now, or that is not known yet. Nothing is sent then. */
    rewinding: () => Boolean(editing?.blocked(selected().id)),
    dictations, aloud, features: () => features() ?? {}, searches, linksToAsk, researches,
    asks,
    /** What such a message of the open chat may do with the user's computer: only with `on` it is offered. `off`: the user turned it off there. `preparing` and `offline` pass by themselves. `unavailable`: it cannot be had now, though it is chosen. The rest say why it cannot be chosen. */
    computerUse({ model, research }: Asks): ComputerUse {
      const listed = models().some(({ id }) => id === model);
      const { history, settings, channel, computerFailed, computerReady } = state();
      if (selected().temporary) return "temporary";
      if (settings.computer === false) return "settings";
      if (listed && !takesTools(model)) return "otherModel";
      if (unsent.withoutComputer()) return "off";
      if (research) return "research";
      if (!online() || channel.state === "failed") return "offline";
      if (history.settingsUnreadable || history.state === "failed" || (models().length && !listed)) return "unavailable";
      if (mayCompute() && computerReady) return listed ? "on" : "preparing";
      return computerFailed ? "unavailable" : "preparing";
    },
    foldersOn, foldersGo,
    /** What makes new files in folders, where the service offers it. */
    folderWriter: () => features()?.folder?.includes("folder-create") ? writing : undefined,
    /** The same for what was made already, which needs no service. */
    createdWith: () => !features() || features()!.folder?.includes("folder-create") ? writing : undefined,
    /** Reads the folders of the open chat again, where that failed and nothing can be sent before. */
    readFolders: () => choice?.known(selected().id, unsent.folders()) === false ? () => void choice.refresh().catch(() => {}) : undefined,
    /** Why this computer cannot open what it keeps of folders, where the open chat has used one. */
    foldersBlocked: () => unsent.folders().length || usedFolder() ? folders?.blocked() : undefined,
    /** The last reply read a folder that is not added here: it was on another device, or is taken off. A question that waits for its folder says so itself. */
    folderElsewhere: () => !unsent.folders().length && usedFolder() && unsent.hold() !== "folder",
    /** What such a message of the open chat may do with its folders. */
    folderUse({ model, research }: Asks): FolderUse {
      if (features() && !features()!.folder) return "unavailable";
      const blocked = folders?.blocked();
      if (blocked) return blocked;
      if (selected().temporary) return "temporary";
      if (models().some(({ id }) => id === model) && !takesTools(model)) return "otherModel";
      // Something else may be written in the field meanwhile.
      if (research || asks().research) return "research";
      if (!online() || state().channel.state === "failed") return "offline";
      // Its permissions could not be read.
      if (unsent.folders().length > foldersOn().length) return "unavailable";
      return foldersOn().some(({ available }) => !available) ? "gone" : "on";
    },
    setChatComputer: (on: boolean) => batch(() => { engine.setChatComputer(on); unsent.noteComputer(on); }),
    /** Whether the next message of the open chat asks for a research. */
    researching: () => Boolean(unsent.draft().research),
    setResearching: (on: boolean) => unsent.writeDraft(({ research: _, ...draft }) => on ? { ...draft, research: true } : draft),
    /** For a message with links while it is not known yet what the service does or what the user said of links: resolves once it is, or after a while without. */
    linksWait: (text: string) => ((!features() && proving()) || state().history.state === "loading") && !linksGivenUp && linksIn(text).length
      ? Promise.race([Promise.all([connecting, loaded]), new Promise((resolve) => setTimeout(resolve, LINKS_WAIT))]).then(() => { linksGivenUp = true; }, () => { linksGivenUp = true; }) : undefined,
    decideLink: ({ link }: Link, opens: string | false) => void decidedLinks.set(link, opens), computer: () => state().computer, computerWaits: () => state().computerWaits, links,
    /** Sends the draft of a chat, or puts it in the queue while a reply is written there, the connection is being proven or the chat is being read. While its files are being read it waits for them. Returns which, or nothing when it cannot go now. */
    sendDraft, proving,
    /** Whether a message to the open chat goes, or waits to go by itself. */
    takesMessage: () => ready() || proving() || readingIn(selected()),
    /** Asks beside the open chat: in `chat`, or a new one. Returns that chat's id, or nothing when it cannot be sent now. */
    ask(question: string, chat?: Conversation) {
      const asked = chat ? modelOf(chat) : newModel();
      if (!open() || !models().some(({ id }) => id === asked)) return undefined;
      const id = chat?.id ?? engine.add();
      return unsent.sendTo(id, question, asked) ? id : undefined;
    },
    /** Puts all chats into the bin. What was written and not sent goes for good, once they are there. */
    binAll: () => toAll(async () => {
      const result = await engine.binAll();
      if (result !== "left") await unsent.clear().catch(() => {});
      return result;
    }),
    /** What a question about `all` chats or the `bin` is about, as the service has it now. Nothing when it cannot be asked. */
    asked: async (which: "all" | "bin"): Promise<Asked | undefined> => await engine.refreshList() ? engine.asked(which) : undefined,
    /** Deletes the chats for good that the user was asked about. What was written for each goes once the service has done it, and for all of them at the end. */
    async removeAll(asked: Asked): Promise<AllDone> {
      const result = await engine.removeAll(asked);
      if (result === "left") return result;
      return unsent.clear([NEW, ...asked.chats.map(({ chat }) => chat)]).then(() => result, () => "left");
    },
    emptyBin: (asked: Asked) => engine.emptyBin(asked),
    reconnecting: () => state().reconnecting,
    /** Whether a reply ended in a chat that is not open. */
    unread: computed(() => state().conversations.some(({ unread, archived, binnedUntil }) => unread && !archived && !binnedUntil)),
    streaming: computed(() => messages().some((message) => message.role === "assistant" && message.status === "streaming")),
    /** Whether the service has yet to confirm a stop. */
    stopping: computed(() => messages().some((message) => message.role === "assistant" && message.run.state === "cancelling")),
    ready,
  };
}
