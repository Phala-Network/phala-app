// How the events of a run become a reply. No state of its own: the same events
// give the same conversation, on every device and after every restart.
import type { AssistantMessage, Conversation, MessagePart, ReplyStatus, RunEvent, Verification } from "./types";

/** An event and when it arrived. */
export type ReceivedEvent = RunEvent & { at: number };

export function changeReply(conversation: Conversation, replyId: string, update: (reply: AssistantMessage) => AssistantMessage): Conversation {
  return {
    ...conversation,
    messages: conversation.messages.map((message) => message.id === replyId && message.role === "assistant" ? update(message) : message),
  };
}

export function applyEvent(conversation: Conversation, replyId: string, item: ReceivedEvent): Conversation {
  const { event } = item;
  const next = changeReply(conversation, replyId, (reply) => addEvent(reply, item));
  if (event.type !== "title" || next.renamed) return next;
  return { ...next, title: cleanTitle(event.title) || next.title };
}

/** An event the reply already holds changes nothing. */
function addEvent(reply: AssistantMessage, { cursor, at, event }: ReceivedEvent): AssistantMessage {
  const { run } = reply;
  if (run.state !== "open" || cursor <= run.cursor) return reply;
  const next = { ...reply, run: { ...run, cursor, at } };
  switch (event.type) {
    case "snapshot":
      return { ...next, parts: event.parts };
    case "text": {
      const last = reply.parts.at(-1);
      return { ...next, parts: last?.type === "text"
        ? replaceLast(reply.parts, { ...last, text: last.text + event.text })
        : [...reply.parts, { type: "text", text: event.text }] };
    }
    case "reasoning": {
      const last = reply.parts.at(-1);
      const ms = at - run.at;
      return { ...next, parts: last?.type === "reasoning"
        ? replaceLast(reply.parts, { ...last, text: last.text + event.text, ms: last.ms + ms })
        : [...reply.parts, { type: "reasoning", text: event.text, ms }] };
    }
    case "verification":
      return withProof(next, event.verification);
    case "finish":
      return { ...next, status: "done", cut: event.cut };
    case "end":
      return endReply({ ...next, error: event.state === "failed" ? event.error : undefined }, event.state === "failed" ? "error" : event.state);
    case "usage":
      return { ...next, usage: event.usage };
    case "title":
      return next;
  }
}

/** Nothing more will come. A reply that is not complete has no proof to show, and one whose check never ended is not proven. */
export function endReply(reply: AssistantMessage, status: Exclude<ReplyStatus, "streaming">): AssistantMessage {
  const verification = reply.proofs.at(-1)?.verification;
  return withProof({ ...reply, status, run: { ...reply.run, state: "over" } }, status !== "done" ? undefined
    : verification?.state === "verifying" ? { state: "failed", detail: "The check did not finish." } : verification);
}

/** Sets the proof of the run that writes the reply now. Those of earlier runs stay. */
export function withProof(reply: AssistantMessage, verification?: Verification): AssistantMessage {
  return { ...reply, proofs: [...reply.proofs.filter(({ run }) => run !== reply.run.id), { run: reply.run.id, verification }] };
}

/** The weakest proof of a reply's runs stands for the whole reply. */
export function verificationOf({ proofs }: AssistantMessage): Verification | undefined {
  for (const state of ["failed", "unreachable"] as const) {
    const found = proofs.find(({ verification }) => verification?.state === state);
    if (found) return found.verification;
  }
  if (proofs.some(({ verification }) => !verification)) return undefined;
  return (proofs.find(({ verification }) => verification?.state === "verifying") ?? proofs[0])?.verification;
}

const replaceLast = (parts: readonly MessagePart[], part: MessagePart) => [...parts.slice(0, -1), part];

/** By code points, so a cut never splits an emoji. */
export const cutTitle = (text: string) => [...text].slice(0, 60).join("");

/** Models like to quote a title, end it with a period or mark it as a heading. */
function cleanTitle(text: string): string {
  const line = text.trim().split("\n", 1)[0]!;
  return cutTitle(line.replace(/^[#\s"'“”‘’「《*]+|["'“”‘’」》*.。\s]+$/g, ""));
}
