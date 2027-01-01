// Asks for replies: what a model reads, what is kept of it, and room for more.
import { isUsable, nextToCover, shortened } from "./compaction";
import { uuidv7 } from "./ids";
import { askMemory, memoryText, ownWords, withAnswer } from "./memory";
import type { Records, Upload } from "./records";
import { beginRun } from "./reply";
import type { Start } from "./runs";
import type { Chats } from "./state";
import { mergeItems } from "./stored";
import { activePath, append, attachmentsOf, textOf, versionsOf } from "./tree";
import { type Bytes, fromBase64, utf8 } from "../service/bytes";
import { type AssistantMessage, type Attachment, ChatError, type ChatErrorKind, type ChatSettings, type ChatTransport, type Conversation, type Features, type FilePart, type Memory, type Message, type Turn } from "./types";

export interface AskingOptions {
  transport: ChatTransport;
  /** Tokens a model reads, when the catalog says so. Without it a chat is not summarised. */
  contextLength?: (model: string) => number | undefined;
  /** Whether this model can search the web now. Without it none can. */
  searches?: (model: string) => boolean;
  /** The user's computer, as far as the service lets this model use it. */
  computerFor?: (model: string) => Features["computer"];
  /** A document as the user attached it, if it is still at hand. */
  originalOf?: (attachment: string) => Bytes | undefined;
  /** How long the user wants this model to think in this chat, empty for as usual. Without it, or without an answer, that cannot be chosen. */
  thinking?: (model: string, conversation: Conversation) => string | undefined;
  /** What a model is called, while the catalog has it. */
  nameOf?: (model: string) => string | undefined;
  chats: Chats;
  records: Records;
  now: () => number;
  newId: () => string;
  answered: <T>(task: Promise<T>) => Promise<T>;
  follow: (id: string, replyId: string, begin: Start) => Promise<void>;
  reconnect: () => void;
}

/** Names of 255 bytes at most, each a single step of a path that reads as it is, and no two alike. */
export function uploadNames(names: readonly string[]): string[] {
  const taken = new Set<string>();
  return names.map((name) => {
    const clean = name.replace(/[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069/\\]/gu, "_").trim().replace(/^\.+$/, "") || "file";
    const [, stem, ending] = /^(.+?)(\.[^.]{1,16})?$/s.exec(clean)!;
    for (let number = 1; ; number++) {
      const end = `${number > 1 ? ` (${number})` : ""}${ending ?? ""}`;
      let start = [...stem!];
      while (utf8(start.join("") + end).length > 255) start = start.slice(0, -1);
      const unique = start.join("") + end;
      if (taken.has(unique)) continue;
      taken.add(unique);
      return unique;
    }
  });
}

/** What the user attached since a model last used the computer: one with saved files has everything from before. */
function newAttachments(messages: readonly Message[], saved: boolean): Attachment[] {
  const last = !saved ? -1 : messages.findLastIndex((message) => message.role === "assistant" && message.parts.some(({ type }) => type === "tool"));
  return messages.slice(last + 1).flatMap((message) => message.role === "user" ? attachmentsOf(message) : []);
}

/** After this a question goes without the computer. */
const SETTINGS_WAIT = 10_000;
/** Why a file does not get to the computer, now or later. */
const WITHOUT: ReadonlySet<ChatErrorKind> = new Set(["storageFull", "tooLarge", "notFound"]);

/** A reply to write again: the messages down to it, and what should be different. */
type Again = Required<Pick<Turn, "messages" | "wish">>;

export function createAsking(options: AskingOptions) {
  const { transport, records, now, newId, answered, follow, reconnect } = options;
  const { lifetime, state, publish, find, change, updateReply, replyOf, open, streaming } = options.chats;
  /** How replies were asked for that are written in place of another. */
  const wishes = new Map<string, Again>();
  /** Replies that a model refused as too long, by the compaction that makes room for them. */
  const waiting = new Map<string, string>();
  /** Texts of the projects' files, by file. */
  const texts = new Map<string, Promise<string>>();

  const projectOf = ({ project }: Conversation) => state().projects.find(({ id }) => id === project);
  /** The documents every reply of this chat reads. */
  const filesFor = (conversation: Conversation | undefined): Promise<FilePart[]> | undefined => {
    const project = conversation && projectOf(conversation);
    return project?.files.length ? Promise.all(project.files.map(async ({ textSize: _, ...file }) => {
      const text = texts.get(file.id) ?? records.projectFile(project.id, file.id);
      texts.set(file.id, text);
      text.catch(() => texts.delete(file.id));
      return { ...file, type: "file" as const, text: await text };
    })) : undefined;
  };
  /** Whether the user lets models use the computer. Right after the start that is not known yet, here or on a new device. */
  const allowsComputer = async () => {
    const asked = () => state().history.state === "loading" || state().history.behind;
    for (const end = Date.now() + SETTINGS_WAIT; asked() && Date.now() < end && !lifetime.signal.aborted;) await new Promise((resolve) => setTimeout(resolve, 50));
    const { history, settings } = state();
    return history.state === "ready" && !history.behind && !history.settingsUnreadable && settings.computer !== false;
  };
  /** The computer gets files as they were. Of a document that is not at hand any more, it gets the text. */
  const prepareComputer = async (conversation: Conversation | undefined, before: AssistantMessage) => {
    if (!await allowsComputer()) return undefined;
    const path = conversation ? activePath(conversation) : [];
    const files = newAttachments(path.slice(0, path.findIndex(({ id }) => id === before.id)), Boolean(records.computer()?.files)).map((part): Upload => {
      if (part.type === "image") return { id: part.id, name: part.name, content: () => fromBase64(part.dataUrl.slice(part.dataUrl.indexOf(",") + 1)) };
      const original = options.originalOf?.(part.id);
      const whole = original ?? utf8(part.text);
      return { id: part.id, name: original || whole.length === part.size ? part.name : `${part.name}.txt`, content: () => whole };
    });
    const names = uploadNames(files.map(({ name }) => name));
    try {
      return await records.prepareComputer(files.map((file, index) => ({ ...file, name: names[index]! })));
    } catch (error) {
      // It is on for everybody: what it has no room for, or that it was deleted just now, keeps no question from its answer.
      if (error instanceof ChatError && WITHOUT.has(error.kind)) return undefined;
      throw error;
    } finally {
      publish({ ...state(), computer: records.computer() });
    }
  };
  const instructionsFor = (conversation: Conversation) =>
    [state().settings.instructions, projectOf(conversation)?.instructions, state().settings.remember && !conversation.temporary && memoryText(state().settings.memories ?? [])].filter(Boolean).join("\n\n") || undefined;

  /** `seen` is the list that was edited, when that took a while: what changed since stays changed. */
  const setMemory = (change: Pick<ChatSettings, "remember" | "memories" | "computer">, seen?: readonly Memory[]) => {
    // It could never be stored.
    if (state().history.settingsUnreadable) return;
    if (seen && change.memories) change = { ...change, memories: mergeItems(seen, change.memories, state().settings.memories ?? []) };
    const before = state().settings.memories;
    publish({ ...state(), settings: { ...state().settings, ...change } });
    records.saveSettings(change, before);
  };

  /** Asks what to keep of the question, once for each. Nobody waits for it, and a failure keeps nothing. */
  const remember = async (id: string, replyId: string) => {
    const conversation = find(id);
    const reply = replyOf(id, replyId);
    const question = conversation?.messages.find((message) => message.id === reply?.parentId);
    if (!conversation || !reply || reply.compaction || conversation.temporary || !state().settings.remember || question?.role !== "user" || versionsOf(conversation, reply).length > 1) return;
    const text = ownWords(textOf(question));
    if (!text) return;
    const { memories: asked = [] } = state().settings;
    const turn: Turn = { id: uuidv7(now()), model: reply.model, instructions: askMemory(asked), messages: [{ ...question, parts: [{ type: "text", text }] }] };
    let answer = "";
    try {
      await answered(transport.start(turn, lifetime.signal));
      for await (const item of transport.follow(turn.id, 0, lifetime.signal)) {
        if (item === "alive") continue;
        const { event } = item;
        if (event.type === "snapshot") answer = textOf(event);
        else if (event.type === "text") answer += event.text;
        else if (event.type === "end" && event.state !== "done") return;
      }
    } catch {
      return;
    }
    const { remember: on, memories = [] } = state().settings;
    const next = withAnswer(memories, answer, (said): Memory => ({ id: newId(), text: said, createdAt: now(), from: question.id }), asked);
    if (on && next !== memories && !lifetime.signal.aborted && find(id)) setMemory({ memories: next });
  };

  /** Starts a run that writes a reply already in the conversation. */
  const run = (id: string, before: AssistantMessage, { resume, again }: { resume?: boolean; again?: Again } = {}) => {
    const begun = beginRun(before, { id: uuidv7(now()), startedAt: now() });
    updateReply(id, before.id, () => ({ ...begun, verification: before.verification?.state === "failed" ? before.verification : { state: "verifying" } }));
    const conversation = find(id)!;
    const path = activePath(conversation);
    const { temporary } = conversation;
    const { messages, compaction } = shortened(conversation, resume ? path : again?.messages ?? path.slice(0, -1));
    const searches = Boolean(conversation.search && options.searches?.(before.model));
    const offered = temporary ? undefined : options.computerFor?.(before.model);
    // The user turned the search on for this chat.
    const computer = offered && (!searches || offered.withSearch) ? offered : undefined;
    void follow(id, before.id, { before, computer: Boolean(computer), turn: {
      id: begun.run.id, model: before.model, resume, instructions: instructionsFor(conversation),
      messages, summary: compaction && textOf(compaction), wish: again?.wish,
      search: searches || undefined, edits: computer?.edits,
      thinking: options.thinking?.(before.model, conversation) || undefined,
      title: (conversation.messages.length === 2 && !conversation.renamed && !temporary) || undefined,
    } });
  };

  /** Has the earlier messages summarised when the chat gets long, so that the next question does not have to wait, or once a model refused it. */
  const makeRoom = (id: string, { id: replyId, model, error }: AssistantMessage) => {
    const conversation = find(id);
    const refused = error?.kind === "contextTooLong";
    if (!conversation || conversation.binnedUntil || activePath(conversation).at(-1)?.id !== replyId) return;
    let compaction = conversation.compactions?.find(({ status }) => status === "streaming");
    if (!compaction) {
      const parentId = nextToCover(conversation, options.contextLength?.(model), refused);
      if (!parentId) return;
      const path = activePath(conversation);
      const { messages, compaction: earlier } = shortened(conversation, path.slice(0, path.findIndex((message) => message.id === parentId) + 1));
      const before: AssistantMessage = {
        role: "assistant", compaction: true, id: newId(), parentId, createdAt: now(), model, status: "streaming", parts: [], responses: [],
        run: { id: uuidv7(now()), cursor: 0, at: now(), state: "open" },
      };
      compaction = beginRun(before, { id: before.run.id, startedAt: now() });
      change(id, (current) => ({ ...current, compactions: [...current.compactions ?? [], compaction!] }));
      void follow(id, compaction.id, { before: compaction, turn: {
        id: compaction.run.id, model, compaction: true, messages, summary: earlier && textOf(earlier), instructions: instructionsFor(conversation),
      } });
    }
    if (refused) waiting.set(compaction.id, replyId);
  };

  /** Asks again for the reply that waited for this compaction, unless the user went on meanwhile. */
  const goOn = (id: string, compaction: AssistantMessage) => {
    const reply = replyOf(id, waiting.get(compaction.id) ?? "");
    waiting.delete(compaction.id);
    if (!reply || !isUsable(compaction) || reply.error?.kind !== "contextTooLong" || activePath(find(id)!).at(-1)?.id !== reply.id || !free(id)) return;
    run(id, { ...reply, parts: [], responses: [] }, { again: wishes.get(reply.id) });
  };

  /** Asks for a reply to the message shown last. */
  const answer = (id: string, parentId: string, model: string, again?: Again) => {
    const reply: AssistantMessage = {
      role: "assistant", id: newId(), parentId, createdAt: now(), model, status: "streaming", parts: [], responses: [],
      run: { id: uuidv7(now()), cursor: 0, at: now(), state: "open" },
    };
    // Kept with the chat, so that it goes on in the same way later and on other devices.
    const level = options.thinking?.(model, find(id)!);
    if (level !== undefined && find(id)!.thinking?.[model] === undefined) change(id, (conversation) => ({ ...conversation, thinking: { ...conversation.thinking, [model]: level } }));
    const name = options.nameOf?.(model);
    if (name && find(id)!.names?.[model] !== name) change(id, (conversation) => ({ ...conversation, names: { ...conversation.names, [model]: name } }));
    change(id, (conversation) => ({ ...append(conversation, reply), updatedAt: now(), archived: undefined }));
    if (again) wishes.set(reply.id, again);
    run(id, reply, { again });
  };

  /** Whether a new run may start here. While one is still open, its stream is tried again instead. */
  const free = (id: string) => {
    if (find(id)?.binnedUntil || find(id)?.behind) return false;
    if (streaming(id)) {
      reconnect();
      return false;
    }
    return open();
  };

  return { wishes, filesFor, prepareComputer, setMemory, remember, makeRoom, goOn, answer, run, free };
}
