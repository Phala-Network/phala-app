// Asks for replies: what a model reads, what is kept of it, and room for more.
import { isUsable, nextToCover, shortened } from "./compaction";
import { uuidv7 } from "./ids";
import { offeredLinks } from "./links";
import { cleanName } from "./names";
import { askMemory, memoryText, ownWords, withAnswer } from "./memory";
import type { Records } from "./records";
import { applyEvent, beginRun, weakest } from "./reply";
import { isPlan, plannedFor, withoutReport } from "./research";
import { cleanPassage, type Passage, rewriteInstructions, rewriteQuestion } from "./rewrite";
import type { Start } from "./runs";
import { allowsComputer, type Chats } from "./state";
import { mergeItems } from "./stored";
import { activePath, append, attachmentsOf, isWholeFile, textOf, versionsOf } from "./tree";
import { type Bytes, utf8 } from "../service/bytes";
import { ChatError, type AssistantMessage, type ChatSettings, type ChatTransport, type Conversation, type Features, type FilePart, type Memory, type Turn } from "./types";

export interface AskingOptions {
  transport: ChatTransport;
  /** Tokens a model reads, when the catalog says so. Without it a chat is not summarised. */
  contextLength?: (model: string) => number | undefined;
  /** Whether this model can search the web now. Without it none can. */
  searches?: (model: string) => boolean;
  /** Whether it can read the pages that the user linked, and may. */
  readsLinks?: (model: string) => boolean;
  /** The user's computer, as far as the service lets this model use it. */
  computerFor?: (model: string) => Features["workspace"];
  /** A document as the user attached it, if it is still at hand. */
  originalOf?: (attachment: string) => Bytes | undefined;
  /** How long the user wants this model to think in this chat, empty for as usual. Without it, or without an answer, that cannot be chosen. */
  thinking?: (model: string, conversation: Conversation) => string | undefined;
  /** For a run that nobody waits for, so that it ends though this device is gone. Nothing where the service keeps to none. */
  limit?: () => Turn["limit"];
  /** What a model is called, while the catalog has it. */
  nameOf?: (model: string) => string | undefined;
  chats: Chats;
  records: Records;
  now: () => number;
  newId: () => string;
  answered: <T>(task: Promise<T>) => Promise<T>;
  follow: (id: string, replyId: string, begin: Start) => Promise<void>;
  reconnect: () => void;
  /** Has the place for the computer made, which takes a while. Never rejects. */
  makeComputer: () => Promise<void>;
}

/** Names of 255 bytes at most, each a single step of a path that reads as it is, and no two alike. */
export function uploadNames(names: readonly string[]): string[] {
  const taken = new Set<string>();
  return names.map((name) => {
    const clean = cleanName(name);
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

/** After this a question goes without the computer. */
const FILES_TIME = 60_000;
/** The same, while it is not known whether there is one: for all questions together, from the first that waits. */
const COMPUTER_TIME = 3_000;

/** A reply to write again: the messages down to it, and what should be different. */
type Again = Required<Pick<Turn, "messages" | "wish">>;

export function createAsking(options: AskingOptions) {
  const { transport, records, now, newId, answered, follow, reconnect } = options;
  const { lifetime, state, publish, whileTrue, find, change, updateReply, replyOf, open, streaming } = options.chats;
  /** How replies were asked for that are written in place of another. */
  const wishes = new Map<string, Again>();
  /** Whether the computer was chosen as each reply was asked for. */
  const computers = new Map<string, boolean | undefined>();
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
  /** A temporary chat has no computer, nor one where the user turned it off. `chosen`: what was said of this question, which counts instead. */
  const isWithout = (id: string, chosen?: boolean) => { const chat = find(id); return chat?.temporary === true || !(chosen ?? chat?.computer !== false); };
  /** What this model may use of the computer in this chat now. */
  const computerNow = (id: string, model: string, chosen?: boolean) => !isWithout(id, chosen) && allowsComputer(state()) ? options.computerFor?.(model) : undefined;
  /** Aborts when no question waits for the computer any more. */
  let patience: AbortController | undefined;
  /**
   * Waits a little for the computer where there is no place for it yet, as in the first question of a new person: until
   * the settings are read and the place is made. It ends at once when the computer is off, and with the signal.
   */
  const awaitComputer = (id: string, model: string, signal: AbortSignal, chosen?: boolean): Promise<void> | undefined => {
    const isUnknown = () => state().history.state === "loading" || (state().history.state === "ready" && !state().history.settingsHeard);
    const isAwaited = () => !records.computerPlace() && !isWithout(id, chosen) && state().settings.computer !== false && (isUnknown() || Boolean(computerNow(id, model, chosen)));
    if (patience?.signal.aborted || signal.aborted || !options.computerFor?.(model) || !isAwaited()) return undefined;
    if (!patience) {
      const begun = patience = new AbortController();
      setTimeout(() => begun.abort(), COMPUTER_TIME);
    }
    const unknown = whileTrue(isUnknown);
    const awaited = whileTrue(isAwaited);
    const ends = [patience.signal, signal, awaited.signal];
    return new Promise((resolve) => {
      const end = () => {
        unknown.end();
        awaited.end();
        for (const over of ends) over.removeEventListener("abort", end);
        resolve();
      };
      for (const over of ends) over.addEventListener("abort", end);
      // It goes on when the wait is over. What fails is tried again with the next question.
      const make = () => { if (computerNow(id, model, chosen)) void options.makeComputer().then(end); };
      if (unknown.signal.aborted) make();
      else unknown.signal.addEventListener("abort", make);
    });
  };
  /**
   * Sends the documents of the question to the service, for this run alone, as they were attached. Of one that is not
   * at hand any more it gets the text. It ends with each of the signals. Whatever goes wrong, the question goes without the computer.
   */
  const prepareComputer = async (id: string, { parentId, model }: AssistantMessage, run: string, signals: readonly AbortSignal[], chosen?: boolean): Promise<Turn["computer"]> => {
    const offered = computerNow(id, model, chosen);
    const question = find(id)?.messages.find((message) => message.id === parentId);
    if (!offered || !question) return undefined;
    const chat = records.computerPlace();
    if (!chat) {
      // For the next question.
      void options.makeComputer();
      return undefined;
    }
    const files = attachmentsOf(question).flatMap((part) => {
      if (part.type !== "file") return [];
      const original = options.originalOf?.(part.id);
      const data = original ?? utf8(part.text);
      return [{ id: part.id, name: original || isWholeFile(part) ? part.name : `${part.name}.txt`, data }];
    }).filter(({ data }) => data.length <= offered.maxFileBytes).slice(0, offered.maxFiles);
    const names = uploadNames(files.map(({ name }) => name));
    const late = new AbortController();
    const timer = setTimeout(() => late.abort(), FILES_TIME);
    const abandon = () => late.abort();
    for (const signal of signals) signal.addEventListener("abort", abandon);
    try {
      for (const file of files) {
        if (late.signal.aborted || signals.some(({ aborted }) => aborted) || !records.sendRunFile) return undefined;
        await records.sendRunFile(run, chat, file, late.signal);
      }
      return { chat, files: files.map((file, index) => ({ id: file.id, name: names[index]! })) };
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
      for (const signal of signals) signal.removeEventListener("abort", abandon);
    }
  };
  /** What is remembered of other chats stays out of a research, whose words leave as queries. */
  const instructionsFor = (conversation: Conversation, alone = false) =>
    [state().settings.instructions, projectOf(conversation)?.instructions, !alone && state().settings.remember && !conversation.temporary && memoryText(state().settings.memories ?? [])].filter(Boolean).join("\n\n") || undefined;

  /** `seen` is the list that was edited, when that took a while: what changed since stays changed. */
  const setMemory = (change: Pick<ChatSettings, "remember" | "memories" | "links" | "computer">, seen?: readonly Memory[]) => {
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
    const turn: Turn = { id: uuidv7(now()), model: reply.model, instructions: askMemory(asked), messages: [{ ...question, parts: [{ type: "text", text }] }], limit: options.limit?.() };
    let answer = "";
    try {
      await answered(transport.start(turn, lifetime.signal));
      for await (const item of transport.follow(turn.id, 0, lifetime.signal)) {
        if (item === "alive") continue;
        const { event } = item;
        if (event.type === "snapshot") answer = textOf(event);
        else if (event.type === "text") answer += event.text;
        // The last fact may be half of one.
        else if (event.type === "finish" && event.truncated) return;
        else if (event.type === "end" && event.state !== "done") return;
      }
    } catch {
      return;
    }
    const { remember: on, memories = [] } = state().settings;
    const next = withAnswer(memories, answer, (said): Memory => ({ id: newId(), text: said, createdAt: now(), from: question.id }), asked);
    if (on && next !== memories && !lifetime.signal.aborted && find(id)) setMemory({ memories: next });
  };

  /**
   * Has a model write one passage of a document anew, in a run that is not stored. Rejects when it
   * could not, or only in part, so that nothing is changed then.
   */
  const rewrite = async (passage: Passage, wish: string, model: string, signal: AbortSignal): Promise<{ text: string; verified: boolean }> => {
    const at = now();
    const turn: Turn = {
      id: uuidv7(at), model, instructions: rewriteInstructions,
      messages: [{ role: "user", id: newId(), parentId: null, createdAt: at, parts: [{ type: "text", text: rewriteQuestion(passage, wish) }] }],
    };
    let reply = beginRun({ role: "assistant", id: newId(), parentId: null, createdAt: at, model, status: "streaming", parts: [], responses: [], run: { id: turn.id, cursor: 0, at, state: "open" } }, { id: turn.id, startedAt: at });
    const stopped = AbortSignal.any([signal, lifetime.signal]);
    const stop = () => void transport.cancel(turn.id).catch(() => {});
    stopped.addEventListener("abort", stop, { once: true });
    try {
      stopped.throwIfAborted();
      await answered(transport.start(turn, stopped));
      let [finished, ended] = [false, false];
      for await (const item of transport.follow(turn.id, 0, stopped)) {
        if (item === "alive") continue;
        reply = applyEvent(reply, item);
        finished ||= item.event.type === "finish" && !item.event.truncated;
        ended ||= item.event.type === "end" && item.event.state === "done";
      }
      stopped.throwIfAborted();
      if (reply.error) throw new ChatError(reply.error.kind, reply.error.message);
      const text = cleanPassage(textOf(reply), passage.text);
      if (!finished || !ended || !text) throw new ChatError("interrupted", "The passage is not whole.");
      const found = await Promise.all(reply.responses.flatMap(({ receipt }) => receipt ? answered(transport.check(receipt, model, stopped)).catch(() => ({ state: "unreachable" as const })) : []));
      return { text, verified: weakest(reply.responses, found)?.state === "verified" };
    } finally {
      stopped.removeEventListener("abort", stop);
    }
  };

  /** Starts a run that writes a reply already in the conversation. */
  const run = (id: string, before: AssistantMessage, { resume, again, withComputer = find(id)?.computer }: { resume?: boolean; again?: Again; withComputer?: boolean } = {}) => {
    computers.set(before.id, withComputer);
    const research = again ? undefined : plannedFor(find(id)!, before);
    if (research && resume) before = withoutReport(before);
    const begun = beginRun(before, { id: uuidv7(now()), startedAt: now() });
    updateReply(id, before.id, () => ({ ...begun, verification: before.verification?.state === "failed" ? before.verification : { state: "verifying" } }));
    const conversation = find(id)!;
    const path = activePath(conversation);
    const { temporary } = conversation;
    const { messages, compaction } = shortened(conversation, resume && !research ? path : again?.messages ?? path.slice(0, -1));
    const plan = (!again && !research && isPlan(conversation, before)) || undefined;
    const alone = Boolean(plan || research);
    void follow(id, before.id, { before, withComputer, turn: {
      id: begun.run.id, model: before.model, resume, instructions: instructionsFor(conversation, alone),
      messages, summary: compaction && textOf(compaction), wish: again?.wish,
      search: (!alone && conversation.search && options.searches?.(before.model)) || undefined,
      plan, research,
      links: (!plan && options.readsLinks?.(before.model) && offeredLinks(messages)) || undefined,
      thinking: options.thinking?.(before.model, conversation) || undefined,
      title: (!research && conversation.messages.length === 2 && !conversation.renamed && !temporary) || undefined,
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
      // What it says goes into the research that waits for it.
      const reply = replyOf(id, replyId)!;
      const alone = Boolean(plannedFor(conversation, reply)) || isPlan(conversation, reply);
      compaction = beginRun(before, { id: before.run.id, startedAt: now() });
      change(id, (current) => ({ ...current, compactions: [...current.compactions ?? [], compaction!] }));
      void follow(id, compaction.id, { before: compaction, turn: {
        id: compaction.run.id, model, compaction: true, messages, summary: earlier && textOf(earlier), instructions: instructionsFor(conversation, alone),
      } });
    }
    if (refused) waiting.set(compaction.id, replyId);
  };

  /** Asks again for the reply that waited for this compaction, unless the user went on meanwhile. */
  const goOn = (id: string, compaction: AssistantMessage) => {
    const reply = replyOf(id, waiting.get(compaction.id) ?? "");
    waiting.delete(compaction.id);
    if (!reply || !isUsable(compaction) || reply.error?.kind !== "contextTooLong" || activePath(find(id)!).at(-1)?.id !== reply.id || !free(id)) return;
    const withComputer = computers.get(reply.id);
    // A research has its finished steps, and repeats none of them.
    if (plannedFor(find(id)!, reply)) run(id, reply, { resume: true, withComputer });
    else run(id, { ...reply, parts: [], responses: [] }, { again: wishes.get(reply.id), withComputer });
  };

  /** Asks for a reply to the message shown last. */
  const answer = (id: string, parentId: string, model: string, again?: Again, withComputer?: boolean) => {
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
    run(id, reply, { again, withComputer });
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

  return { wishes, filesFor, computerNow, awaitComputer, prepareComputer, setMemory, remember, rewrite, makeRoom, goOn, answer, run, free };
}
