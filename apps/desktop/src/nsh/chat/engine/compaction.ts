// Which earlier messages a summary stands for, and which to summarise next: the
// rules of `StoredCompaction` and `startRun` in services/chat/openapi.yaml.
import { activePath, textOf } from "./tree";
import type { AssistantMessage, Conversation, Message } from "./types";

/** The share of what a model reads at which a chat is summarised, and that a summary may read itself. */
const FULL = 0.75;
/** The share that has to be new since the last summary before the next one is worth its price. */
const NEW = 0.1;
/** So many questions at the end stay as they are, with their replies. */
const KEPT = 2;

export const isUsable = (compaction: AssistantMessage) =>
  compaction.status === "done" && !compaction.truncated && Boolean(textOf(compaction));

/** The newest usable summary down to this message. */
const usableAt = ({ compactions = [] }: Conversation, messageId: string) =>
  compactions.filter((made) => made.parentId === messageId && isUsable(made)).reduce<AssistantMessage | undefined>(
    (newest, made) => newest && newest.createdAt > made.createdAt ? newest : made, undefined);

/** The summary to show below a message: the one being written, or the one that counts. */
export const compactionBelow = (conversation: Conversation, messageId: string) =>
  conversation.compactions?.find(({ parentId, status }) => parentId === messageId && status === "streaming") ?? usableAt(conversation, messageId);

const lastQuestion = (path: readonly Message[]) => path.findLastIndex(({ role }) => role === "user");

/** The summary that counts for the last question of this path, and which message is the last one it covers. */
function inUse(conversation: Conversation, path: readonly Message[]) {
  for (let at = lastQuestion(path) - 1; at >= 0; at--) {
    const compaction = usableAt(conversation, path[at]!.id);
    if (compaction) return { at, compaction };
  }
  return undefined;
}

/** What a model is sent of these messages: a summary, if there is one, and those after it. */
export function shortened(conversation: Conversation, path: readonly Message[]): { messages: readonly Message[]; compaction?: AssistantMessage } {
  const used = inUse(conversation, path);
  return used ? { messages: path.slice(used.at + 1), compaction: used.compaction } : { messages: path };
}

/**
 * Tokens of a reply and of what later requests send again, as the model counted them. Pages, searches and
 * steps are in every call of its run but the first, and later requests carry none of them.
 */
export function tokensOf(message: Message): number | undefined {
  if (message.role !== "assistant") return undefined;
  const last = message.responses.at(-1);
  const first = message.responses.find(({ runId }) => runId === last?.runId);
  return last?.usage && (first?.usage ?? last.usage).inputTokens + last.usage.outputTokens;
}

/**
 * How much the messages after one, down to another, added. A reply that was counted
 * with a new summary has less than the one before it, and then adds nothing here.
 */
function growth(path: readonly Message[], after: number, to: number): number {
  let [grown, before] = [0, tokensOf(path[after]!) ?? 0];
  for (const message of path.slice(after + 1, to + 1)) {
    const tokens = tokensOf(message) ?? before;
    grown += Math.max(0, tokens - before);
    before = tokens;
  }
  return grown;
}

/**
 * The last message to summarise now, a finished reply. Nothing while the chat has
 * room or too little is new since the last summary, unless it was `refused` as too
 * long, nor when no part fits the model.
 */
export function nextToCover(conversation: Conversation, contextLength: number | undefined, refused: boolean): string | undefined {
  if (!contextLength) return undefined;
  const full = contextLength * FULL;
  const path = activePath(conversation);
  if (!refused && (tokensOf(path.at(-1)!) ?? 0) <= full) return undefined;
  const used = inUse(conversation, path);
  /** What the summary saves in a request that was counted without it. */
  const saved = used ? (tokensOf(path[used.at]!) ?? 0) - (used.compaction.responses.at(-1)?.usage?.outputTokens ?? 0) : 0;
  const fitting = path.flatMap((message, at) => {
    const tokens = tokensOf(message);
    if (message.role !== "assistant" || message.status !== "done" || message.erased || !tokens || at <= (used?.at ?? -1) || at > lastQuestion(path)) return [];
    return tokens - (used && message.createdAt < used.compaction.createdAt ? saved : 0) <= full ? [{ at, id: message.id }] : [];
  });
  const kept = path.flatMap(({ role, erased }, at) => role === "user" && !erased ? [at] : []).at(-KEPT) ?? 0;
  const next = fitting.findLast(({ at }) => at < kept) ?? (refused ? fitting.at(-1) : undefined);
  return next && used && !refused && growth(path, used.at, next.at) < contextLength * NEW ? undefined : next?.id;
}
