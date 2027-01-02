// Deep research: a plan that the user can change, then a run of its own that works
// through it. Here is what that means for the messages of a chat.
import { tokensOf } from "./compaction";
import { activePath, textOf } from "./tree";
import type { AssistantMessage, ChatModel, Conversation, Message, MessagePart, PagePart, SearchPart, StepPart, UserMessage } from "./types";

export const MOST_STEPS = 6;
export const STEP_LENGTH = 500;
/** A model that reads less has no room for the pages of a step. */
export const LEAST_CONTEXT = 64_000;

/** The planning turn never searches. Only the first one can ask for clarification. */
const STEPS = `Give two to ${MOST_STEPS} steps, each one question or topic to find out, in an order in which later steps can build on earlier ones. Write each in one sentence on a line of its own, numbered like "1. ", in the language of the user, and nothing else.`;
export const PLAN = `The user wants a thorough report based on web research. Do not search yet. If a material detail is missing, ask one message with at most three short questions that could change the research, in the user's language. Use plain questions without numbering. Do not suggest answers, choices or prompts to press, and do not write a plan in that message. Otherwise write the research plan. ${STEPS}`;
export const AFTER_ANSWER = `The user has answered your questions. Do not search yet or ask the user anything else. Write the research plan now using the details given. ${STEPS}`;

/** The steps that a model wrote: its numbered lines, without what stands below one. A single one counts only alone, as an answer may have one too. */
export function stepsIn(text: string): string[] | undefined {
  const lines = text.split("\n").filter((line) => line.trim());
  const steps = lines.flatMap((line) => /^ {0,2}(?:\*\*)?\d{1,2}[.)、](?:\*\*)?\s*(.*\S)/.exec(line)?.[1]?.replace(/\*\*/g, "").slice(0, STEP_LENGTH) ?? []);
  return steps.length > 1 || (steps.length === 1 && lines.length === 1) ? steps.slice(0, MOST_STEPS) : undefined;
}

/** The plan as the message that starts the research, for models and older versions to read. */
export const planText = (start: string, steps: readonly string[]) => [start, ...steps.map((step, index) => `${index + 1}. ${step}`)].join("\n");

const question = (conversation: Conversation, reply: AssistantMessage): UserMessage | undefined => {
  const asked = conversation.messages.find(({ id }) => id === reply.parentId);
  return asked?.role === "user" && !asked.erased ? asked : undefined;
};

/** The steps that this reply works through. */
export const plannedFor = (conversation: Conversation, reply: AssistantMessage): readonly string[] | undefined => question(conversation, reply)?.research?.steps;
/** The links of the message that this reply answers. A research answers the one that asked for its plan. */
export function linksFor(conversation: Conversation, reply: AssistantMessage): readonly string[] {
  const asked = question(conversation, reply);
  const plan = asked?.research?.steps && conversation.messages.find(({ id }) => id === asked.parentId);
  return (plan && plan.role === "assistant" ? question(conversation, plan) : asked)?.links ?? [];
}
/** Whether this reply is to be a plan. */
export const isPlan = (conversation: Conversation, reply: AssistantMessage): boolean => {
  const asked = question(conversation, reply)?.research;
  return Boolean(asked && !asked.steps);
};

/** A user record that carries the plan to the research run. Its text is protocol, not a person's words. */
export const isResearchStart = (message: Message): message is UserMessage => message.role === "user" && message.research?.steps !== undefined;

/** Whether the plan reply has a research start below it, so its numbered text is already shown there. */
export const startedPlan = (conversation: Conversation, reply: AssistantMessage): boolean =>
  isPlan(conversation, reply) && (() => {
    const path = activePath(conversation);
    const next = path[path.findIndex(({ id }) => id === reply.id) + 1];
    return next?.role === "user" && next.research?.steps !== undefined;
  })();

/** Whether the next user message answers a clarification before the plan. */
export const needsResearchAnswer = (conversation: Conversation): boolean => {
  const reply = activePath(conversation).at(-1);
  if (reply?.role !== "assistant" || reply.status !== "done" || !isPlan(conversation, reply)) return false;
  const text = textOf(reply);
  return !afterAnswer(conversation, reply) && !stepsIn(text) && /[?？]/.test(text);
};

/** After clarification only the editable plan is shown, even if the model asks again. */
export const afterAnswer = (conversation: Conversation, reply: AssistantMessage) => question(conversation, reply)?.research?.answered;

/** The steps of a plan that can still be started, which is so until something follows it. */
export function openPlan(conversation: Conversation, reply: AssistantMessage, text: string): string[] | undefined {
  if (reply.status !== "done" || !isPlan(conversation, reply)) return;
  const path = activePath(conversation);
  if (path.at(-1)?.id !== reply.id) return;
  const steps = stepsIn(text);
  if (steps || !afterAnswer(conversation, reply)) return steps;
  // A second question is no plan. Keep the user's own scope as one editable step.
  const scope = path.slice(-4).filter((message) => message.role === "user" && !message.erased && message.research).map(textOf).join(" ").trim();
  return scope ? [scope.slice(0, STEP_LENGTH)] : undefined;
}

const WORK: ReadonlySet<MessagePart["type"]> = new Set(["step", "search", "page", "steer", "outcome"]);
/** How many parts at the beginning of a reply are the work of a research. 0 for any other reply. */
export const workIn = (parts: readonly MessagePart[]): number => parts.some(({ type }) => type === "step") ? parts.findLastIndex(({ type }) => WORK.has(type)) + 1 : 0;

/** A report is written anew when the research goes on. */
export const withoutReport = (reply: AssistantMessage): AssistantMessage =>
  ({ ...reply, parts: reply.parts.slice(0, reply.parts.findLastIndex(({ type }) => WORK.has(type) && type !== "outcome") + 1) });

const ofType = <Type extends MessagePart["type"]>(parts: readonly MessagePart[], type: Type) => parts.filter((part): part is Extract<MessagePart, { type: Type }> => part.type === type);

/** What a research worked on, for where it has no report yet. */
export const titlesIn = (parts: readonly MessagePart[]) => [...new Set(ofType(parts, "step").map(({ title }) => title))].join(", ");

/** What was done: steps with notes, searches that were made and pages that were read. */
export function doneIn(parts: readonly MessagePart[]): { steps: number; searches: number; pages: number } {
  const steps: StepPart[] = ofType(parts, "step"), searches: SearchPart[] = ofType(parts, "search"), pages: PagePart[] = ofType(parts, "page");
  return {
    steps: new Set(steps.filter(({ notes }) => notes !== undefined).map(({ index }) => index)).size,
    searches: searches.filter(({ error }) => error !== "empty").length, pages: pages.filter(({ read }) => read).length,
  };
}

/** Whether the report names this source. */
export const isNamed = (text: string, n: number) => text.includes(`[${n}]`);

/** Without the marks that only the model and the service read. */
export const withoutMarks = (notes: string) => notes.replace(/【(\d+)†[^】]*】/g, "[$1]");

/**
 * Tokens of a step and of the report, by the limits of the service: 3 searches and 3 pages, or 4 of each.
 * Each call of the model has the whole chat besides. Reckoned, and not measured.
 */
const STEP = { calls: [7, 9], input: [70_000, 160_000], output: [3_000, 8_000] } as const;
const REPORT = { input: [10_000, 20_000], output: [4_000, 10_000] } as const;

/** What a research is likely to cost, from and to, in US dollars. `chat`: the tokens of what the model reads in each call before anything was found. */
export function estimate(price: NonNullable<ChatModel["price"]>, steps: number, chat: number): [number, number] {
  const cost = (end: 0 | 1) => (((STEP.input[end] + STEP.calls[end] * chat) * steps + REPORT.input[end] + chat) * price.input + (STEP.output[end] * steps + REPORT.output[end]) * price.output) / 1_000_000;
  return [cost(0), cost(1)];
}

/** The same with two digits, the lower end rounded down and the upper one up. */
export function roundedEstimate(...of: Parameters<typeof estimate>): [number, number] {
  const [from, to] = estimate(...of);
  const rounded = (cost: number, round: (value: number) => number) => {
    if (!cost) return 0;
    const unit = 10 ** (Math.floor(Math.log10(cost)) - 1);
    return Number((round(Number((cost / unit).toPrecision(12))) * unit).toPrecision(2));
  };
  return [rounded(from, Math.floor), rounded(to, Math.ceil)];
}

/** Tokens of the chat down to this message, as the model counted them, or else by the length of its texts. */
export function chatTokens(conversation: Conversation, messageId: string): number {
  const byId = new Map(conversation.messages.map((message) => [message.id, message]));
  let letters = 0;
  for (let message = byId.get(messageId); message; message = byId.get(message.parentId ?? "")) {
    const counted = tokensOf(message);
    if (counted) return counted + Math.ceil(letters / 2);
    letters += message.parts.reduce((sum, part) => sum + ("text" in part && typeof part.text === "string" ? part.text.length : 0), 0);
  }
  return Math.ceil(letters / 2);
}

/** What it did cost, by what the model counted. Nothing while a call did not say. */
export function costOf({ responses }: AssistantMessage, price: NonNullable<ChatModel["price"]>): number | undefined {
  if (!responses.length || !responses.every(({ usage }) => usage)) return undefined;
  return responses.reduce((sum, { usage }) => sum + (usage!.inputTokens * price.input + usage!.outputTokens * price.output) / 1_000_000, 0);
}
