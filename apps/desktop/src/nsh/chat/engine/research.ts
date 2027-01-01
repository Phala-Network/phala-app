// Deep research: a plan that the user can change, then a run of its own that works
// through it. Here is what that means for the messages of a chat.
import { activePath } from "./tree";
import type { AssistantMessage, ChatModel, Conversation, Message, MessagePart, PagePart, SearchPart, StepPart, UserMessage } from "./types";

export const MOST_STEPS = 6;
export const STEP_LENGTH = 500;
/** A model that reads less has no room for the pages of a step. */
export const LEAST_CONTEXT = 64_000;

/** Asked for behind the question, in place of an answer. */
export const PLAN = `The user wants a thorough report on this from a research on the web. Do not answer yet, and do not search. Write the plan of the research: two to ${MOST_STEPS} steps, each one question or topic to find out, in an order in which later steps can build on earlier ones. Write each in one sentence on a line of its own, numbered like "1. ", in the language of the user, and nothing else.`;

/** The steps that a model wrote. Nothing where it wrote something else, such as a question to the user. */
export function stepsIn(text: string): string[] | undefined {
  const lines = text.split("\n").filter((line) => line.trim());
  const steps = lines.flatMap((line) => /^\s*(?:\*\*)?\d{1,2}[.)、](?:\*\*)?\s*(.*\S)/.exec(line)?.[1]?.replace(/\*\*/g, "").slice(0, STEP_LENGTH) ?? []);
  return steps.length && steps.length >= lines.length - 2 ? steps.slice(0, MOST_STEPS) : undefined;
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

/** The steps of a plan that can still be started, which is so until something follows it. */
export function openPlan(conversation: Conversation, reply: AssistantMessage, text: string): string[] | undefined {
  return reply.status === "done" && activePath(conversation).at(-1)?.id === reply.id && isPlan(conversation, reply) ? stepsIn(text) : undefined;
}

const WORK: ReadonlySet<MessagePart["type"]> = new Set(["step", "search", "page", "steer"]);
/** How many parts at the beginning of a reply are the work of a research. 0 for any other reply. */
export const workIn = (parts: readonly MessagePart[]): number => parts.some(({ type }) => type === "step") ? parts.findLastIndex(({ type }) => WORK.has(type)) + 1 : 0;

/** A report is written anew when the research goes on. */
export const withoutReport = (reply: AssistantMessage): AssistantMessage => ({ ...reply, parts: reply.parts.slice(0, workIn(reply.parts)) });

const ofType = <Type extends MessagePart["type"]>(parts: readonly MessagePart[], type: Type) => parts.filter((part): part is Extract<MessagePart, { type: Type }> => part.type === type);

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

/** Tokens of a step and of the report, as the limits of the service allow: 3 searches and 3 pages, or 4 of each. Reckoned, and not measured. */
const STEP = { input: [80_000, 130_000], output: [3_000, 8_000] } as const;
const REPORT = { input: [10_000, 15_000], output: [4_000, 10_000] } as const;

/** What a research is likely to cost, from and to, in US dollars. */
export function estimate(price: NonNullable<ChatModel["price"]>, steps: number): [number, number] {
  const cost = (end: 0 | 1) => ((STEP.input[end] * steps + REPORT.input[end]) * price.input + (STEP.output[end] * steps + REPORT.output[end]) * price.output) / 1_000_000;
  return [cost(0), cost(1)];
}

/** What it did cost, by what the model counted. Nothing while a call did not say. */
export function costOf({ responses }: AssistantMessage, price: NonNullable<ChatModel["price"]>): number | undefined {
  if (!responses.length || !responses.every(({ usage }) => usage)) return undefined;
  return responses.reduce((sum, { usage }) => sum + (usage!.inputTokens * price.input + usage!.outputTokens * price.output) / 1_000_000, 0);
}

/** The question of a research and its plan, for the run that works through it. */
export const isResearch = (message: Message): boolean => message.role === "user" && Boolean(message.research?.steps);
