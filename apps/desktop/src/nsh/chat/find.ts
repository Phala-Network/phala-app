// Finds text in the open chat. A browser's own search cannot: only the messages near the view are on the page.
import { type TextViewDocument, type TextViewRange, TextView } from "nsh/base";
import { displayMath } from "./engine/markdown";
import { passagesOf } from "./engine/quote";
import { textOf } from "./engine/tree";
import type { Message, MessagePart } from "./engine/types";

export interface Match {
  messageId: string;
  /** Which part of a reply, or passage of a sent message. */
  place: number;
  range: TextViewRange;
}

/** The matches within one place. */
export interface Found {
  ranges: TextViewRange[];
  /** The one gone to, by its place among them. */
  current?: number;
}

/** Words as they were typed, shown by the same view as a reply so that matches can be marked. */
export const asDocument = (text: string): TextViewDocument => ({ blocks: [{
  type: "paragraph", content: text.split("\n").flatMap((line, index) => [...(index ? [{ type: "break" as const }] : []), { type: "text" as const, text: line }]),
}] });

/** Reading Markdown takes time, and a part never changes once it is written. */
const read = new WeakMap<MessagePart, string>();
function plainOf(part: MessagePart): string {
  if (part.type !== "text") return "";
  let text = read.get(part);
  if (text === undefined) read.set(part, text = TextView.plainText(TextView.parse(displayMath(part.text))));
  return text;
}

/** The line of a code block that has the match gone to. */
export function lineIn(code: string, { place, range }: Match, message: Message): number | undefined {
  const at = range.start - placesOf(message)[place]!.indexOf(code);
  return at >= 0 && at < code.length ? code.slice(0, at).split("\n").length - 1 : undefined;
}

const placesOf = (message: Message) => message.role === "user" ? passagesOf(textOf(message)).map(({ text }) => text) : message.parts.map(plainOf);

/** What to look for. Any space also finds a line break. */
export function pattern(query: string): RegExp | undefined {
  const words = query.trim().split(/\s+/).filter(Boolean).map((word) => word.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&"));
  // Unlike a comparison in lower case, this keeps the places right in every script.
  return words.length ? new RegExp(words.join("\\s+"), "gi") : undefined;
}

/** From the first message to the last. */
export function findMatches(messages: readonly Message[], query: string): Match[] {
  const wanted = pattern(query);
  if (!wanted) return [];
  return messages.flatMap((message) => placesOf(message).flatMap((text, place) =>
    [...text.matchAll(wanted)].map((match) => ({ messageId: message.id, place, range: { start: match.index, end: match.index + match[0].length } }))));
}
