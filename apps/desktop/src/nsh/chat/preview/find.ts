// What of a reply can be opened beside the chat. It is read from the messages each
// time, so nothing about it is stored or sent.
import { textOf } from "../engine/tree";
import type { Message } from "../engine/types";

export type PreviewKind = "page" | "drawing" | "diagram" | "document";

export interface PreviewItem {
  messageId: string;
  /** Its place among those of the reply. */
  place: number;
  kind: PreviewKind;
  /** What it calls itself, if it does. */
  title?: string;
  source: string;
}

/** A document of its own, rather than an example inside an answer. */
const DOCUMENT_LINES = 10;
/** A whole reply reads as a document from this length and number of headings. */
const LONG_REPLY = 3000;
const LONG_REPLY_HEADINGS = 3;

/** The closed code blocks, with the first word after their fence. A reply that was cut off ends with an open one. */
function blocksOf(markdown: string): { language: string; code: string }[] {
  const blocks: { language: string; code: string }[] = [];
  let open: { fence: string; indent: number; language: string; lines: string[] } | undefined;
  for (const line of markdown.split("\n")) {
    const [, indent = "", fence, info = ""] = /^((?:[-*+]\s+|\d+[.)]\s+|\s)*)(`{3,}|~{3,})(.*)$/.exec(line) ?? [];
    if (!open) {
      if (fence && !(fence.startsWith("`") && info.includes("`"))) open = { fence, indent: indent.length, language: info.trim().split(/\s/)[0]!.toLowerCase(), lines: [] };
    } else if (fence?.startsWith(open.fence) && !info.trim()) {
      blocks.push({ language: open.language, code: open.lines.join("\n") });
      open = undefined;
    } else open.lines.push(line.slice(Math.min(open.indent, line.search(/\S|$/))));
  }
  return blocks;
}

function kindOf(language: string, code: string): PreviewKind | undefined {
  const text = code.trim();
  if (language === "mermaid") return text ? "diagram" : undefined;
  if (language === "markdown" || language === "md") return text.split("\n").length >= DOCUMENT_LINES ? "document" : undefined;
  if (!["", "html", "htm", "xhtml", "svg", "xml"].includes(language)) return undefined;
  if (/^(?:<\?xml[^>]*>\s*|<!--[^]*?-->\s*|<!doctype svg[^>]*>\s*)*<svg[\s>][^]*<\/svg>$/i.test(text)) return "drawing";
  // Pieces of a page stay code: alone they would look like nothing the model meant.
  return /^(?:<!--[^]*?-->\s*)*(?:<!doctype html[^>]*>|<html[\s>])[^]*<\/html>$/i.test(text) ? "page" : undefined;
}

const NAMED: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " " };

function titleOf(kind: PreviewKind, source: string): string | undefined {
  const found = kind === "document" ? /^#{1,2}\s+(.+?)\s*#*$/m.exec(source)?.[1]?.replace(/[*_`]/g, "")
    : kind === "diagram" ? /^---\n[^]*?^title:\s*(.+)$[^]*?^---$/m.exec(source)?.[1]
      : /<title[^>]*>([^<]+)<\/title>/i.exec(source)?.[1]?.replace(/&(#?\w+);/g, (mark, name: string) => NAMED[name] ?? mark);
  return found?.replace(/\s+/g, " ").trim() || undefined;
}

/** A message never changes once it is written. */
const read = new WeakMap<Message, readonly PreviewItem[]>();

export function itemsOf(message: Message): readonly PreviewItem[] {
  if (message.role !== "assistant" || message.erased || message.status === "streaming") return [];
  let items = read.get(message);
  if (!items) {
    const text = textOf(message);
    const found = blocksOf(text).flatMap(({ language, code }) => {
      const kind = kindOf(language, code);
      return kind ? [{ kind, source: code }] : [];
    });
    if (!found.length && text.length >= LONG_REPLY && (text.match(/^#{1,3}\s/gm)?.length ?? 0) >= LONG_REPLY_HEADINGS) found.push({ kind: "document", source: text });
    read.set(message, items = found.map((item, place) => ({ ...item, messageId: message.id, place, title: titleOf(item.kind, item.source) })));
  }
  return items;
}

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

/** Whether a page has code of its own that would have to run. */
export const hasScripts = (page: string) => /<script\b|<[^>]+\son\w+\s*=|javascript:/i.test(page);

/** Whether it asks for something from elsewhere, which it does not get. A link to another page is no such thing. */
export function needsOthers(source: string): boolean {
  const elsewhere = String.raw`(?:https?:|wss?:)?\/\/[^\s"'\x60)]`;
  return [
    String.raw`<(?!a\b|area\b)[a-z][^>]*\s(?:src|srcset|poster|data|background)\s*=\s*["']?\s*${elsewhere}`,
    String.raw`<(?:link|image|use)\b[^>]*\shref\s*=\s*["']?\s*${elsewhere}`,
    String.raw`url\(\s*["']?${elsewhere}`,
    String.raw`@import\s+["']${elsewhere}`,
    String.raw`\b(?:fetch|import|importScripts|WebSocket|EventSource)\s*\(\s*["'\x60]${elsewhere}`,
    String.raw`\bfrom\s*["']${elsewhere}`,
  ].some((pattern) => new RegExp(pattern, "i").test(source));
}

const ENDINGS: Record<PreviewKind, string> = { page: "html", drawing: "svg", diagram: "mmd", document: "md" };

/** A name for the file, from its title without what a file system would not take. */
export const fileName = ({ kind, title }: PreviewItem, fallback: string) =>
  `${(title ?? fallback).replace(/[\\/:*?"<>|\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").replace(/^[. ]+|[. ]+$/g, "").slice(0, 80) || "preview"}.${ENDINGS[kind]}`;
