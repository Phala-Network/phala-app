// The frozen copy of a chat that a link leads to: what is in it, and its bytes.
// SPEC.md of services/chat describes the form.
import { type Bytes, fromBase64, fromUtf8, toBase64, utf8 } from "../service/bytes";
import { cleanName } from "../engine/names";
import { attachmentsOf, sourcesOf, textOf } from "../engine/tree";
import { isResearchStart } from "../engine/research";
import type { Attachment, Message, Source } from "../engine/types";
import { canShow } from "../image-metadata";

/** A picture or a file's text, or only that there was one. */
export type SharedAttachment =
  | { type: "image"; dataUrl: string }
  | { type: "file"; name: string; text: string }
  | { type: "omitted"; kind: "image" | "file" };

export interface SharedMessage {
  role: "user" | "assistant";
  /** The name of the model that wrote it. */
  model?: string;
  text: string;
  attachments: readonly SharedAttachment[];
  sources: readonly Source[];
}

export interface SharedChat {
  title: string;
  sharedAt: number;
  expiresAt: number;
  messages: readonly SharedMessage[];
}

interface Choice {
  pictures: boolean;
  files: boolean;
  modelName: (id: string) => string;
}

const PICTURE = /^data:(image\/(?:png|jpeg|webp|gif));base64,/;

function attachmentIn(part: Attachment, { pictures, files }: Choice): SharedAttachment {
  if (part.type === "file") return files ? { type: "file", name: part.name, text: part.text } : { type: "omitted", kind: "file" };
  return pictures && PICTURE.test(part.dataUrl) && canShow(part.dataUrl) ? { type: "image", dataUrl: part.dataUrl } : { type: "omitted", kind: "image" };
}

/** What a copy has of the messages on screen, and nothing else: each field is named here. It ends before a reply that is still being written. */
export function sharedMessages(messages: readonly Message[], choice: Choice): SharedMessage[] {
  const end = messages.findIndex((message) => message.role === "assistant" && message.status === "streaming");
  return messages.slice(0, end < 0 ? undefined : end).filter(({ erased }) => !erased).filter((message) => !isResearchStart(message)).map((message): SharedMessage => ({
    role: message.role,
    ...(message.role === "assistant" && { model: choice.modelName(message.model) }),
    text: textOf(message),
    attachments: attachmentsOf(message).map((part) => attachmentIn(part, choice)),
    sources: sourcesOf(message).map(({ n, url, title }) => ({ n, url, title })),
  })).filter(({ text, attachments }) => text || attachments.length);
}

const VERSION = 1;
/** Before the JSON: its length. */
const HEAD = 4;

/** Pictures follow the JSON as they are, one after another: in Base64 they would be a third larger. */
export function pack({ title, sharedAt, expiresAt, messages }: SharedChat): Bytes {
  const pictures: Bytes[] = [];
  const json = utf8(JSON.stringify({
    version: VERSION, title, sharedAt, expiresAt,
    messages: messages.map((message) => ({
      ...message,
      attachments: message.attachments.map((part) => {
        if (part.type !== "image") return part;
        const [start, mediaType] = PICTURE.exec(part.dataUrl) ?? [];
        if (!start) throw new Error("Not a picture for a copy.");
        const bytes = fromBase64(part.dataUrl.slice(start.length));
        pictures.push(bytes);
        return { type: "image", mediaType, size: bytes.length };
      }),
    })),
  }));
  const whole = new Uint8Array(HEAD + json.length + pictures.reduce((sum, { length }) => sum + length, 0));
  new DataView(whole.buffer).setUint32(0, json.length);
  let at = HEAD;
  for (const piece of [json, ...pictures]) {
    whole.set(piece, at);
    at += piece.length;
  }
  return whole;
}

/** The copy was made by a newer version of the app. */
export class NewerCopy extends Error {
  override readonly name = "NewerCopy";
}

const refuse = (what: string): never => { throw new Error(`Not a shared chat: ${what}.`); };
const text = (value: unknown, what: string): string => typeof value === "string" ? value : refuse(what);
const count = (value: unknown, what: string): number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : refuse(what);
const list = (value: unknown, what: string): unknown[] => Array.isArray(value) ? value : refuse(what);
const fields = (value: unknown, what: string): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : refuse(what);

/** Reads a copy that anybody may have made. What is not of this form is refused. */
export function unpack(whole: Bytes): SharedChat {
  if (whole.length < HEAD) refuse("length");
  let at = HEAD + new DataView(whole.buffer, whole.byteOffset).getUint32(0);
  if (at > whole.length) refuse("length");
  const copy = fields(JSON.parse(fromUtf8(whole.subarray(HEAD, at))), "copy");
  if (count(copy.version, "version") > VERSION) throw new NewerCopy("The copy is of a newer version.");
  const picture = (part: Record<string, unknown>): SharedAttachment => {
    const start = `data:${text(part.mediaType, "picture")};base64,`;
    const end = at + count(part.size, "picture");
    if (!PICTURE.test(start) || end > whole.length) refuse("picture");
    const dataUrl = start + toBase64(whole.subarray(at, end));
    at = end;
    return canShow(dataUrl) ? { type: "image", dataUrl } : { type: "omitted", kind: "image" };
  };
  const attachment = (value: unknown): SharedAttachment => {
    const part = fields(value, "attachment");
    if (part.type === "image") return picture(part);
    if (part.type === "file") return { type: "file", name: cleanName(text(part.name, "file")), text: text(part.text, "file") };
    if (part.type === "omitted" && (part.kind === "image" || part.kind === "file")) return { type: "omitted", kind: part.kind };
    return refuse("attachment");
  };
  const source = (value: unknown): Source => {
    const { n, url, title } = fields(value, "source");
    return { n: count(n, "source"), url: text(url, "source"), title: text(title, "source") };
  };
  const read: SharedChat = {
    title: text(copy.title, "title"), sharedAt: count(copy.sharedAt, "date"), expiresAt: count(copy.expiresAt, "date"),
    messages: list(copy.messages, "messages").map((value): SharedMessage => {
      const message = fields(value, "message");
      const { role } = message;
      return {
        role: role === "user" || role === "assistant" ? role : refuse("role"),
        ...(message.model !== undefined && { model: text(message.model, "model") }),
        text: text(message.text, "text"),
        attachments: list(message.attachments, "attachments").map(attachment),
        sources: list(message.sources, "sources").map(source),
      };
    }),
  };
  if (at !== whole.length) refuse("length");
  return read;
}
