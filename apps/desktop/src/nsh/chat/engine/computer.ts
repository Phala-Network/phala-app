// Prepare the computer and its uploads for a single run.
import { type Bytes, utf8 } from "../service/bytes";
import { cleanName } from "./names";
import type { Records } from "./records";
import { allowsComputer, type Chats } from "./state";
import { attachmentsOf, isWholeFile } from "./tree";
import type { AssistantMessage, Features, Turn } from "./types";

export interface ComputerOptions {
  chats: Chats;
  records: Records;
  /** The user's computer, as far as the service lets this model use it. */
  computerFor?: (model: string) => Features["workspace"];
  /** A document as the user attached it, if it is still at hand. */
  originalOf?: (attachment: string) => Bytes | undefined;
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

export function createComputer(options: ComputerOptions) {
  const { records, chats: { find, state, whileTrue } } = options;
  /** A temporary chat has no computer, nor one where the user turned it off. */
  const isWithout = (id: string) => { const chat = find(id); return chat?.temporary === true || chat?.computer === false; };
  /** What this model may use of the computer in this chat now. */
  const computerNow = (id: string, model: string) => !isWithout(id) && allowsComputer(state()) ? options.computerFor?.(model) : undefined;
  /** Aborts when no question waits for the computer any more. */
  let patience: AbortController | undefined;
  /**
   * Waits a little for the computer where there is no place for it yet, as in the first question of a new person: until
   * the settings are read and the place is made. It ends at once when the computer is off, and with the signal.
   */
  const awaitComputer = (id: string, model: string, signal: AbortSignal): Promise<void> | undefined => {
    const isUnknown = () => state().history.state === "loading" || (state().history.state === "ready" && !state().history.settingsHeard);
    const isAwaited = () => !records.computerPlace() && !isWithout(id) && state().settings.computer !== false && (isUnknown() || Boolean(computerNow(id, model)));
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
      const make = () => { if (computerNow(id, model)) void options.makeComputer().then(end); };
      if (unknown.signal.aborted) make();
      else unknown.signal.addEventListener("abort", make);
    });
  };
  /**
   * Sends the documents of the question to the service, for this run alone, as they were attached. Of one that is not
   * at hand any more it gets the text. It ends with each of the signals. Whatever goes wrong, the question goes without the computer.
   */
  const prepareComputer = async (id: string, { parentId, model }: AssistantMessage, run: string, signals: readonly AbortSignal[]): Promise<Turn["computer"]> => {
    const offered = computerNow(id, model);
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
  return { computerNow, awaitComputer, prepareComputer };
}
