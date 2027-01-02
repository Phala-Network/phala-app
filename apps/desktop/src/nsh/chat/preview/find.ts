// What of a reply can be opened beside the chat. It is read from the messages each
// time, so nothing about it is stored or sent.
import type { TextViewBlock, TextViewCodeBlock } from "nsh/base";
import { liveText } from "../engine/live-text";
import { textOf, textWithSources } from "../engine/tree";
import type { Message, Passage } from "../engine/types";
import { readMarkdown } from "../markdown-document";

export type PreviewKind = "page" | "drawing" | "diagram" | "document" | "reading";

export interface PreviewItem {
  messageId: string;
  /** Its place among those of the reply. */
  place: number;
  kind: PreviewKind;
  /** What it calls itself, if it does. */
  title?: string;
  source: string;
  /** For a `reading`, the text of a linked page: what of it the reply rests on. */
  passages?: readonly Passage[];
  /** The reply itself, not a code block in it. */
  whole?: boolean;
}

/** A document of its own, rather than an example inside an answer. */
const DOCUMENT_LINES = 10;
/** A whole reply reads as a document from this length and number of headings. */
const LONG_REPLY = 3000;
const LONG_REPLY_HEADINGS = 3;
/** A diagram or drawing up to this length is code to read as well. */
const SHORT_LINES = 40;

// A model may write anything, and all of this runs as soon as a reply is drawn. So each part
// reads forward once: its time grows with the length of the text and no faster.

/** Where the text goes on after white space. */
function skipSpace(text: string, at: number): number {
  while (at < text.length && /\s/.test(text[at]!)) at++;
  return at;
}

/** The code blocks, wherever they are, as the reply shows them: it is read by the same reader. */
function codeIn(blocks: readonly TextViewBlock[]): TextViewCodeBlock[] {
  return blocks.flatMap((block) => {
    if (block.type === "codeBlock") return block;
    if (block.type === "list") return block.items.flatMap(({ children }) => codeIn(children));
    return block.type === "blockquote" || block.type === "details" ? codeIn(block.children) : [];
  });
}

/** Those of a reply that are whole: one that was stopped may end within its last. */
function wholeCode(text: string): TextViewCodeBlock[] {
  const all = codeIn(readMarkdown(text).blocks);
  return liveText(text).code ? all.slice(0, -1) : all;
}

/** Where a page or a drawing begins, after the comments and declarations before it. */
function beginning(text: string): number {
  for (let at = 0; ;) {
    at = skipSpace(text, at);
    const next = text.slice(at, at + 13).toLowerCase();
    const end = next.startsWith("<!--") ? "-->" : next.startsWith("<?xml") || next === "<!doctype svg" ? ">" : undefined;
    if (!end) return at;
    const found = text.indexOf(end, at + 4);
    if (found < 0) return text.length;
    at = found + end.length;
  }
}

function kindOf(language: string, code: string): PreviewKind | undefined {
  const text = code.trim();
  if (language === "mermaid") return text ? "diagram" : undefined;
  if (language === "markdown" || language === "md") return text.split("\n").length >= DOCUMENT_LINES ? "document" : undefined;
  if (!["", "html", "htm", "xhtml", "svg", "xml"].includes(language)) return undefined;
  const at = beginning(text), start = text.slice(at, at + 15), end = text.slice(-7).toLowerCase();
  if (end.endsWith("</svg>")) return /^<svg[\s>]/i.test(start) ? "drawing" : undefined;
  // Pieces of a page stay code: alone they would look like nothing the model meant.
  return end === "</html>" && /^(?:<!doctype html[\s>]|<html[\s>])/i.test(start) ? "page" : undefined;
}

const NAMED: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " " };

/** A longer title is cut. */
const TITLE = 200;

function writtenTitle(kind: PreviewKind, source: string): string | undefined {
  if (kind === "document") {
    const heading = source.split("\n").find((line) => /^##?\s+[^\s#]/.test(line.slice(0, TITLE)));
    return heading?.slice(0, TITLE).replace(/^#+|#+\s*$/g, "").replace(/[*_`]/g, "");
  }
  if (kind === "diagram") {
    const lines = source.trimStart().split("\n"), end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
    return lines[0]!.trim() === "---" && end > 0 ? lines.slice(1, end).find((line) => line.startsWith("title:"))?.slice(6, 6 + TITLE) : undefined;
  }
  const at = source.search(/<title[\s>]/i), from = at < 0 ? -1 : source.indexOf(">", at) + 1;
  return from > 0 ? source.slice(from, from + TITLE).split("<", 1)[0]!.replace(/&(#?\w+);/g, (mark, name: string) => NAMED[name] ?? mark) : undefined;
}

/** In one line, and without marks that turn the direction of the text around it. */
export const titleOf = (kind: PreviewKind, source: string) => writtenTitle(kind, source)?.replace(/\s+/g, " ").replace(/[\p{Cc}\p{Cf}]/gu, "").trim() || undefined;

/** The marks that open a code block. Most replies have none, and need not be read. */
const FENCE = /^[ \t>*+\-\d.)]*(?:```|~~~)/m;

interface Found {
  items: readonly PreviewItem[];
  /** Those with a card in place of their code, by that code. */
  inPlace: ReadonlyMap<string, PreviewItem>;
}
const NONE: Found = { items: [], inPlace: new Map() };
/** A message never changes once it is written. */
const read = new WeakMap<Message, Found>();

function foundIn(message: Message): Found {
  if (message.role !== "assistant" || message.erased || message.status === "streaming") return NONE;
  let found = read.get(message);
  if (!found) {
    const kinds = message.parts.flatMap((part) => part.type === "text" && FENCE.test(part.text) ? wholeCode(part.text) : []).flatMap(({ language, code }): Pick<PreviewItem, "kind" | "source" | "whole">[] => {
      const kind = kindOf(language?.trim().split(/\s/, 1)[0]!.toLowerCase() ?? "", code);
      return kind ? [{ kind, source: code }] : [];
    });
    const text = textOf(message);
    if (!kinds.length && text.length >= LONG_REPLY && (text.match(/^#{1,3}\s/gm)?.length ?? 0) >= LONG_REPLY_HEADINGS) kinds.push({ kind: "document", source: text, whole: true });
    const items = kinds.map((item, place) => ({ ...item, messageId: message.id, place, title: titleOf(item.kind, item.source) }));
    read.set(message, found = { items, inPlace: new Map(items.filter(replacesCode).map((item) => [item.source, item])) });
  }
  return found;
}

export const itemsOf = (message: Message) => foundIn(message).items;

/** What of a reply is edited: the document that it wrote, if that is one, or else all of it. */
export function editedOf(message: Message): string {
  const own = itemsOf(message).filter(({ kind, whole }) => kind === "document" && !whole);
  return own.length === 1 ? own[0]!.source : textWithSources(message);
}

/** What takes the place of a code block. */
export const itemInPlaceOf = (message: Message, code: string) => foundIn(message).inPlace.get(code);

/** Whether its card takes the place of its code in the finished reply. Its code is then in the preview. */
export const replacesCode = ({ kind, source, whole }: PreviewItem) => !whole && (kind === "page" || kind === "document" || source.split("\n").length > SHORT_LINES);

export const sameItem = (a: PreviewItem, b: PreviewItem) => a.messageId === b.messageId && a.place === b.place;

/**
 * The versions of an item in the chat as it is shown, oldest first, itself included.
 * In each reply it is the one of its kind with the same title, or else the only one
 * of its kind: a model that changes a page often changes the title too.
 */
export function versionsOfItem(messages: readonly Message[], item: PreviewItem): PreviewItem[] {
  const own = messages.find(({ id }) => id === item.messageId);
  const single = own !== undefined && itemsOf(own).filter(({ kind }) => kind === item.kind).length === 1;
  const alike = (id: string, items: readonly PreviewItem[]) => {
    const kind = items.filter((other) => other.kind === item.kind);
    if (id === item.messageId) return item;
    const named = kind.find(({ title }) => title && title === item.title);
    return named ?? (kind.length === 1 && single ? kind[0] : undefined);
  };
  return messages.flatMap((message) => alike(message.id, itemsOf(message)) ?? []);
}

/** More characters are shown as source only: a device may take too long to draw them, and holds up the app meanwhile. */
const LARGEST: Record<PreviewKind, number> = { page: 500_000, document: 500_000, reading: 500_000, drawing: 100_000, diagram: 10_000 };
export const tooLarge = ({ kind, source }: Pick<PreviewItem, "kind" | "source">) => source.length > LARGEST[kind];

/** The tags of a page, up to the `>` that is in no value. */
function tagsOf(page: string): string[] {
  const tags: string[] = [];
  const next = />|=\s*["']/g;
  for (let at = page.indexOf("<"); at >= 0; at = page.indexOf("<", at)) {
    if (!/[a-z]/i.test(page[at + 1] ?? "")) { at++; continue; }
    let end = page.length;
    next.lastIndex = at;
    for (let found = next.exec(page); found; found = next.exec(page)) {
      if (found[0] === ">") { end = next.lastIndex; break; }
      const close = page.indexOf(found[0].at(-1)!, next.lastIndex);
      if (close < 0) break;
      next.lastIndex = close + 1;
    }
    tags.push(page.slice(at, end));
    at = end;
  }
  return tags;
}

/** Whether a page or a drawing has code of its own that would have to run. */
export const hasScripts = (source: string) => tagsOf(source).some((tag) => /^<script\b|[\s"'/]on\w+\s*=|javascript:/i.test(tag));

const ELSEWHERE = String.raw`(?:https?:|wss?:)?\/\/[^\s"'\x60)]`;
const LOADS = new RegExp(String.raw`\s(?:src|srcset|poster|data|background)\s*=\s*(?:["']\s*)?${ELSEWHERE}`, "i");
const LINKS = new RegExp(String.raw`[\s:]href\s*=\s*(?:["']\s*)?${ELSEWHERE}`, "i");
const NAMES = new RegExp([
  String.raw`\burl\(\s*(?:["']\s*)?`, String.raw`@import\s+["']`, String.raw`\b(?:fetch|import|importScripts|WebSocket|EventSource)\s*\(\s*["'\x60]`, String.raw`\bfrom\s*["']`,
].map((before) => before + ELSEWHERE).join("|"), "i");

/** Whether it asks for something from elsewhere, which it does not get. A link to another page is no such thing. */
export const needsOthers = (source: string) => NAMES.test(source)
  || tagsOf(source).some((tag) => (!/^<(?:a|area)\b/i.test(tag) && LOADS.test(tag)) || (/^<(?:link|image|use)\b/i.test(tag) && LINKS.test(tag)));

const ENDINGS: Record<PreviewKind, string> = { page: "html", drawing: "svg", diagram: "mmd", document: "md", reading: "txt" };

/** A name for the file, from its title without what a file system would not take. */
export const fileName = ({ kind, title }: Pick<PreviewItem, "kind" | "title">, fallback: string) =>
  `${(title ?? fallback).replace(/[\\/:*?"<>|\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").replace(/^[. ]+|[. ]+$/g, "").slice(0, 80) || "preview"}.${ENDINGS[kind]}`;
