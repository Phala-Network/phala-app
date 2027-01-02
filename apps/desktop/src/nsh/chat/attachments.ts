// Images and documents for a message. Everything is read on this device.
import { Picker, type PickedFile } from "nsh";
import { readFile, stat } from "fs/promises";
import { DocumentError, type DocumentText, fit, numbered, type PdfOptions, type ReadPdf, sizeOf, tidy } from "./documents/document";
import { readOffice } from "./documents/office";
import { type Bytes, toBase64 } from "./service/bytes";
import { cleanName } from "./engine/names";
import type { Attachment, ChatModel, ImagePart } from "./engine/types";
import { t } from "./i18n";
import { fits, isHeic, MAX_MEGAPIXELS, sidesOf, withoutMetadata } from "./image-metadata";
import { isMobileApp } from "../ui";

export const MAX_ATTACHMENTS = 8;
/** Of a picture as it is sent. */
const MAX_IMAGE = 10 * 1024 * 1024;
/** On the longer side, in pixels. The models read no finer ones. */
const MAX_SIDE = 2048;
/** Before it is read. A document may be mostly pictures, of which only its text is kept. */
const MAX_FILE = 50 * 1024 * 1024;
/** The text of the documents of one message: a stored message takes 1 MiB in all. */
const MAX_TEXT = 900 * 1024;
const MIN_ROOM = 4 * 1024;

/**
 * Bytes of text that still fit into a message for this model. English takes
 * about 4 bytes for a token and Chinese no fewer, so 2 for each token of the
 * model's length leave half of it for the chat. The files of a `project` are sent with every message.
 */
export const roomFor = (attachments: readonly Attachment[], model: ChatModel | undefined, project = 0) =>
  attachments.reduce((room, part) => part.type === "file" ? room - sizeOf(part.text) : room, Math.min(MAX_TEXT, (model?.contextLength ?? Infinity) * 2 - project));

/** Documents as they were attached, for the user's computer: a message has only their text. The oldest go first, and all when the app closes. */
const originals = new Map<string, Bytes>();
const MAX_ORIGINALS = 50 * 1024 * 1024;
function keepOriginal(id: string, bytes: Bytes) {
  originals.set(id, bytes);
  let size = [...originals.values()].reduce((sum, { length }) => sum + length, 0);
  for (const [old, { length }] of originals) {
    if (size <= MAX_ORIGINALS) return;
    originals.delete(old);
    size -= length;
  }
}
export const originalOf = (id: string) => originals.get(id);

const IMAGE_TYPES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif",
};

export interface Source {
  name: string;
  type: string;
  size: number;
  read: () => Promise<Uint8Array>;
}

export const sourceOf = (file: File): Source => ({
  name: cleanName(file.name), type: file.type, size: file.size, read: async () => new Uint8Array(await file.arrayBuffer()),
});

/** A file dragged or copied from the desktop: its path is readable because the user chose it. */
export async function sourceOfUri(uri: string): Promise<Source> {
  const { pathname } = new URL(uri);
  let path = pathname;
  // A name that is not UTF-8 is not found under this one, and says so when it is read.
  try { path = decodeURIComponent(pathname); } catch { /* As it is. */ }
  path = path.replace(/^\/([A-Za-z]:)/, "$1");
  const name = cleanName(path.split("/").at(-1) ?? path);
  // One that is gone says so when it is read, and takes no other with it.
  const size = await stat(path).then((file) => file.size, () => 0);
  return { name, type: "", size, read: () => readFile(path) };
}

/** What a phone's camera gives, already small. */
const PHOTO = { maxDimension: MAX_SIDE, quality: 0.85 };

/** The picture upright and with at most `side` pixels on its longer side, without metadata. Rejects for one that cannot be read. */
export type ShrinkPicture = (file: Uint8Array, side: number) => Promise<Uint8Array>;

/** Shows the system's camera. Nothing when the user gives up. */
export type TakePhoto = (options: typeof PHOTO) => Promise<File | undefined>;

export async function takeOne(take: TakePhoto): Promise<Source[]> {
  const photo = await take(PHOTO);
  return photo ? [sourceOf(photo)] : [];
}

/**
 * Opens the platform's photo picker. In a phone's own nobody can choose more than
 * the limit. Any other leaves out the rest without a word, so it may give one more.
 * A phone has the system make its photos smaller, without a word about those that are small.
 */
export async function pickImages(limit: number): Promise<Source[]> {
  const picked = await Picker.pickImages({ multiple: true, ...(isMobileApp ? { limit, maxDimension: MAX_SIDE } : { limit: limit + 1 }) });
  return picked.map(({ file }) => sourceOf(file));
}

/** Gives one more than the limit when the user chose too many. */
export async function pickFiles(limit: number): Promise<Source[]> {
  const picked = await Picker.pickFiles({ multiple: true, limit: limit + 1, maxSize: MAX_FILE });
  return picked.map((file: PickedFile): Source => file.file ? sourceOf(file.file)
    : { name: cleanName(file.name), type: file.type, size: file.size, read: async () => new Uint8Array() });
}

interface ReadOptions extends PdfOptions {
  /** Without it, PDFs cannot be read here. */
  readPdf?: ReadPdf;
  /** Without it, pictures are sent in their own size. */
  shrinkPicture?: ShrinkPicture;
  /** Up to this many bytes, the document itself stays at hand too. */
  original?: number;
}

/** The attachment, or one sentence that says why there is none. */
export async function readSource(source: Source, options: ReadOptions): Promise<Attachment | string> {
  try {
    return await read(source, options);
  } catch (error) {
    options.signal.throwIfAborted();
    return error instanceof DocumentError ? t(`attach.${error.trouble}`, { name: source.name }) : t("attach.unreadName", { name: source.name });
  }
}

async function read(source: Source, { readPdf, shrinkPicture, original, ...options }: ReadOptions): Promise<Attachment | string> {
  const { name, size, type } = source;
  const extension = /\.([^.]+)$/.exec(name)?.[1]?.toLowerCase() ?? "";
  const imageType = Object.values(IMAGE_TYPES).includes(type) ? type : IMAGE_TYPES[extension];
  const tooLarge = (limit: string) => t("attach.tooLarge", { name, limit });
  if (size > MAX_FILE) return tooLarge(formatBytes(MAX_FILE));
  const pdf = extension === "pdf" || type === "application/pdf";
  if (pdf && !readPdf) return t("attach.notText", { name });
  if (["doc", "ppt", "xls"].includes(extension)) throw new DocumentError("oldOffice");
  // Less than a page or two fits beside what the message already holds.
  if (!imageType && options.room < MIN_ROOM) return t("attach.noRoom", { name });
  const bytes = await source.read();
  if (isHeic(bytes)) return t("attach.heic", { name });
  if (imageType) {
    let picture = withoutMetadata(bytes);
    const [width, height] = picture ? sidesOf(picture) : [0, 0];
    if (picture && shrinkPicture && Math.max(width, height) > MAX_SIDE) {
      if (width * height > MAX_MEGAPIXELS * 1e6) return tooLarge(t("attach.megapixels", { count: MAX_MEGAPIXELS }));
      if (!fits(picture)) return t("attach.unpacked", { name });
      picture = withoutMetadata(await shrinkPicture(picture.bytes, MAX_SIDE));
      options.signal.throwIfAborted();
    }
    if (!picture) return t("attach.unreadName", { name });
    if (picture.bytes.length > MAX_IMAGE) return tooLarge(formatBytes(MAX_IMAGE));
    return { type: "image", id: crypto.randomUUID(), name, dataUrl: `data:${picture.type};base64,${toBase64(picture.bytes)}` } satisfies ImagePart;
  }

  // Before it is read: reading a PDF in a browser takes the bytes away.
  const copy = original && bytes.length <= original ? new Uint8Array(bytes) : undefined;
  let document: DocumentText;
  if (pdf) {
    const { pages, of } = await readPdf!(bytes, options);
    const texts = pages.map(tidy);
    if (!texts.some((text) => text)) throw new DocumentError("noText");
    document = { unit: "page", pieces: texts.map((text, index) => numbered("Page", index + 1, text)), of };
  } else if (extension === "docx" || extension === "pptx" || extension === "xlsx") {
    document = await readOffice(bytes, extension, options.signal);
  } else {
    const text = decodeText(bytes);
    if (text === undefined) return t("attach.notText", { name });
    if (!text.trim()) return t("attach.empty", { name });
    document = { unit: "percent", pieces: [text], of: 1 };
  }
  const id = crypto.randomUUID();
  if (copy) keepOriginal(id, copy);
  return { type: "file", id, name, mediaType: type || "text/plain", size, ...fit(document, options.room) };
}

/** `undefined` for anything that is not UTF-8 text: judging by content accepts every code file, whatever its extension. */
export function decodeText(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${Math.round(bytes / (1024 * 1024))} MB`;
}
