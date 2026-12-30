// Images and text files for a message. Everything is read on this device.
import { Picker, type PickedFile } from "nsh";
import { readFile, stat } from "fs/promises";
import type { Attachment, ImagePart } from "./engine/types";

export const MAX_ATTACHMENTS = 8;
/** About 250,000 tokens of English: more than most models accept. */
const MAX_TEXT = 1024 * 1024;
const MAX_IMAGE = 10 * 1024 * 1024;

const IMAGE_TYPES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif",
};

export interface Source {
  name: string;
  type: string;
  size: number;
  read: () => Promise<Uint8Array>;
}

export interface Added {
  attachments: Attachment[];
  /** One sentence for each file that was refused. */
  problems: string[];
}

export const sourceOf = (file: File): Source => ({
  name: file.name, type: file.type, size: file.size, read: async () => new Uint8Array(await file.arrayBuffer()),
});

/** A file dragged or copied from the desktop: its path is readable because the user chose it. */
export async function sourceOfUri(uri: string): Promise<Source> {
  const path = decodeURIComponent(new URL(uri).pathname).replace(/^\/([A-Za-z]:)/, "$1");
  const name = path.split("/").at(-1) ?? path;
  const { size } = await stat(path);
  return { name, type: "", size, read: () => readFile(path) };
}

/** Opens the platform's photo picker. Images are scaled on the device. */
export async function pickImages(limit: number): Promise<Added> {
  const picked = await Picker.pickImages({ multiple: true, limit, maxDimension: 2048, quality: 0.85 });
  return attach(picked.map(({ file }) => sourceOf(file)), limit);
}

export async function pickFiles(limit: number): Promise<Added> {
  const picked = await Picker.pickFiles({ multiple: true, limit, maxSize: MAX_IMAGE });
  return attach(picked.map((file: PickedFile): Source => file.file ? sourceOf(file.file)
    : { name: file.name, type: file.type, size: file.size, read: async () => new Uint8Array() }), limit);
}

/** Reads at most `limit` files and says why each other one is left out. */
export async function attach(sources: readonly Source[], limit: number): Promise<Added> {
  const added: Added = { attachments: [], problems: [] };
  for (const source of sources) {
    if (added.attachments.length >= limit) {
      added.problems.push(`A message takes up to ${MAX_ATTACHMENTS} attachments.`);
      break;
    }
    try {
      const result = await read(source);
      if (typeof result === "string") added.problems.push(result);
      else added.attachments.push(result);
    } catch {
      added.problems.push(`${source.name} could not be read.`);
    }
  }
  return added;
}

async function read(source: Source): Promise<Attachment | string> {
  const { name, size } = source;
  const extension = /\.([^.]+)$/.exec(name)?.[1]?.toLowerCase() ?? "";
  const imageType = Object.values(IMAGE_TYPES).includes(source.type) ? source.type : IMAGE_TYPES[extension];
  const limit = imageType ? MAX_IMAGE : MAX_TEXT;
  if (extension === "pdf" || source.type === "application/pdf") return `${name} is a PDF, which this app cannot read yet. Paste its text instead.`;
  if (size > limit) return `${name} is larger than ${formatBytes(limit)}.`;
  const bytes = await source.read();
  if (imageType) return { type: "image", id: crypto.randomUUID(), name, dataUrl: `data:${imageType};base64,${base64(bytes)}` } satisfies ImagePart;
  const text = decodeText(bytes);
  if (text === undefined) return `${name} is not an image or a text file.`;
  if (!text.trim()) return `${name} is empty.`;
  return { type: "file", id: crypto.randomUUID(), name, mediaType: source.type || "text/plain", size, text };
}

/** `undefined` for anything that is not UTF-8 text: judging by content accepts every code file, whatever its extension. */
function decodeText(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  // Spreading a whole photo would exceed the engine's argument limit.
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${Math.round(bytes / (1024 * 1024))} MB`;
}
