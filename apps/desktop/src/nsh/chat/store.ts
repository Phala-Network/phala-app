import { batch, cleanup, computed, effect, network, signal } from "nsh";
import { createDrafts, joinDrafts, type Kept, type Sending } from "./engine/drafts";
import { createChatEngine, type ChatEngine } from "./engine/engine";
import type { ChatStorage, KeyValues } from "./engine/storage";
import { nearlyFull } from "./engine/history";
import { activePath } from "./engine/tree";
import type { ReadPdf } from "./documents/document";
import { downloadFile, type SaveFile } from "./save-file";
import type { Attachment, ChatModel, ChatState, ChatTransport } from "./engine/types";

/** What a platform does for the chat. What it cannot do, the app does not offer. */
export interface ChatHost {
  /** Saves a file where the user chooses. */
  saveFile?: SaveFile;
  readPdf?: ReadPdf;
  /**
   * Opens this device's encrypted storage for an account, for what the service
   * does not get, such as drafts. Without it that lasts until the app closes.
   */
  openDevice?: (account: string) => Promise<ChatStorage>;
}

export interface ChatStoreOptions {
  transport: ChatTransport;
  storage: ChatStorage;
  /** The account's id at the service. */
  account: string;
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

/** A file whose text is not read yet. */
export interface Reading {
  id: string;
  name: string;
  /** Pages so far, when they are counted. */
  pages?: { read: number; of: number };
  cancel: () => void;
}

export interface ComposerDraft {
  text: string;
  attachments: readonly Attachment[];
  /** They do not hold up the message: what is read after it was sent waits for the next one. */
  reading: readonly Reading[];
}

const NO_DRAFT: ComposerDraft = { text: "", attachments: [], reading: [] };
/** The place of the draft for a chat that does not exist yet. */
const NEW = "new";

export type ChatStore = ReturnType<typeof createChatStore>;

/** The engine as signals, for one mounted page. */
export function createChatStore(options: ChatStoreOptions) {
  const online = computed(options.online ?? (() => network().online));
  let publish = (_state: ChatState) => {};
  const engine: ChatEngine = createChatEngine({
    transport: options.transport,
    storage: options.storage,
    account: options.account,
    device: options.device,
    onChange: (state) => publish(state),
    onStored: (messageId) => noteStored(messageId),
    // Text that arrives within one frame renders once.
    schedule: (apply) => void requestAnimationFrame(apply),
  });
  const state = signal(engine.state());
  publish = state.set;

  const models = signal<readonly ChatModel[]>([]);
  const lifetime = new AbortController();
  cleanup(() => {
    lifetime.abort();
    engine.dispose();
    void kept.then((records) => records?.flush());
  });

  /** Proves the channel, then reads the models over it. */
  const connect = async () => {
    await engine.verify();
    if (engine.state().channel.state !== "verified") return;
    try {
      models.set(await options.transport.listModels(lifetime.signal));
    } catch {
      // The picker keeps what it had; checking again reads them again.
    }
  };
  const loaded = engine.load().then(() => {
    const { conversations, selectedId } = engine.state();
    const untouched = conversations.some(({ id, messages: { length }, body }) => id === selectedId && !length && !body);
    if (options.selected && untouched) engine.select(options.selected);
  });
  // At the start, and when the connection comes back.
  effect(() => {
    if (!online()) return;
    if (engine.state().channel.state === "verified") engine.reconnect();
    else void connect();
  });

  const selected = computed(() => state().conversations.find(({ id }) => id === state().selectedId)!);
  const messages = computed(() => activePath(selected()));

  // A conversation keeps its model. A new one starts with the last choice.
  const preferred = signal(options.model ?? "");
  const picked = signal<Readonly<Record<string, string>>>({});
  const model = computed(() => {
    const own = picked()[selected().id];
    if (own) return own;
    const last = messages().findLast((message) => message.role === "assistant");
    if (last?.role === "assistant") return last.model;
    const listed = models();
    return listed.some(({ id }) => id === preferred()) ? preferred() : listed[0]?.id ?? "";
  });
  const selectedModel = computed(() => models().find(({ id }) => id === model()));

  // Chats not written in share one draft, as only one of them is kept.
  const drafts = signal<Readonly<Record<string, ComposerDraft>>>({});
  const draftKey = () => {
    const { id, messages: { length }, body, temporary } = selected();
    return length || body || temporary ? id : NEW;
  };
  /** Sent, and not known to be stored in the chat, by the place they were written in. */
  let sending: Readonly<Record<string, readonly Sending[]>> = {};
  const isTemporary = (key: string) => Boolean(engine.state().conversations.find(({ id }) => id === key)?.temporary);

  const kept = (options.host?.openDevice?.(options.account) ?? Promise.resolve(undefined)).then((storage) => storage && createDrafts({
    storage, isStored: async (chat, id) => Boolean(await options.storage.record(chat, id)),
  }), () => undefined);
  const keep = (key: string) => {
    if (isTemporary(key)) return;
    const { text, attachments } = drafts()[key] ?? NO_DRAFT;
    const value: Kept = { text, attachments, sending: sending[key] ?? [] };
    void kept.then((records) => records?.keep(key, value));
  };
  const changeDraft = (key: string, update: (draft: ComposerDraft) => ComposerDraft) => {
    drafts.update((all) => ({ ...all, [key]: update(all[key] ?? NO_DRAFT) }));
    keep(key);
  };
  const noteStored = (messageId: string) => {
    for (const [key, messages] of Object.entries(sending)) {
      if (!messages.some(({ id }) => id === messageId)) continue;
      sending = { ...sending, [key]: messages.filter(({ id }) => id !== messageId) };
      keep(key);
    }
  };
  const forget = (keys: readonly string[]) => {
    for (const [place, messages] of Object.entries(sending)) {
      if (!messages.some(({ chat }) => keys.includes(chat))) continue;
      sending = { ...sending, [place]: messages.filter(({ chat }) => !keys.includes(chat)) };
      keep(place);
    }
    for (const key of keys) {
      drafts()[key]?.reading.forEach(({ cancel }) => cancel());
      changeDraft(key, () => NO_DRAFT);
    }
  };
  void kept.then(async (records) => {
    const found = await records?.load();
    if (!found || lifetime.signal.aborted) return;
    // What was typed before this was read comes after it.
    batch(() => found.forEach((draft, key) => changeDraft(key, (typed) => ({ ...typed, ...joinDrafts(draft, typed) }))));
    await loaded;
    const { conversations, history } = engine.state();
    if (history.state === "ready" && !history.unreadable) forget([...found.keys()].filter((key) => key !== NEW && !conversations.some(({ id }) => id === key)));
  }).catch(() => {});

  return {
    saveFile: options.host?.saveFile ?? downloadFile,
    engine, connect, online, models, model, selected, messages, selectedModel,
    conversations: computed(() => state().conversations.filter(({ temporary, messages: { length }, body }) => !temporary && (body || length))),
    channel: () => state().channel,
    settings: () => state().settings,
    history: () => state().history,
    chooseModel(id: string) {
      batch(() => {
        picked.update((all) => ({ ...all, [selected().id]: id }));
        preferred.set(id);
      });
      options.onModelChange?.(id);
    },
    draft: () => drafts()[draftKey()] ?? NO_DRAFT,
    readPdf: options.host?.readPdf,
    writeDraft: (update: (draft: ComposerDraft) => ComposerDraft) => changeDraft(draftKey(), update),
    /** Changes the draft a file is being read for, whichever chat is open by then. A file taken off it changes nothing. */
    writeReading(id: string, update: (draft: ComposerDraft) => ComposerDraft) {
      const key = Object.keys(drafts()).find((key) => drafts()[key]!.reading.some((reading) => reading.id === id));
      if (key !== undefined) changeDraft(key, update);
    },
    /** Sends the draft and empties the field. The draft itself is kept until its chat has stored the message. Files still being read stay with the chat. */
    sendDraft() {
      const from = draftKey();
      const { id: chat, temporary } = selected();
      const { reading, ...draft } = drafts()[from] ?? NO_DRAFT;
      const message = { ...draft, id: crypto.randomUUID() };
      if (!engine.send(message, model())) return false;
      if (!temporary) sending = { ...sending, [from]: [...sending[from] ?? [], { ...message, chat }] };
      drafts.update(({ [from]: _sent, ...others }) => ({ ...others, [chat]: { ...NO_DRAFT, reading } }));
      keep(from);
      return true;
    },
    /** Deletes a chat, and what was written for it and not sent. */
    remove(id: string) {
      engine.remove(id);
      forget([id]);
    },
    removeAll() {
      engine.removeAll();
      sending = {};
      forget([NEW, ...Object.keys(drafts())]);
    },
    reconnecting: () => state().reconnecting,
    /** Whether a reply ended in a chat that is not open. */
    unread: computed(() => state().conversations.some(({ unread }) => unread)),
    /** Whether the next message may be more than the model reads. */
    nearlyFull: computed(() => nearlyFull(messages(), selectedModel())),
    streaming: computed(() => messages().some((message) => message.role === "assistant" && message.status === "streaming")),
    /** Whether the service has yet to confirm a stop. */
    stopping: computed(() => messages().some((message) => message.role === "assistant" && message.run.state === "cancelling")),
    ready: computed(() => online() && !selected().body && state().channel.state === "verified" && Boolean(selectedModel())),
  };
}
