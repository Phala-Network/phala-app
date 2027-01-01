// A photo says where and when it was taken, with which camera, and may carry a
// small copy of itself from before it was cropped. None of that is for a model.
// The picture's own data is copied as it is; only what is known to be needed to
// show it stays: its colours, its animation and which side is up.

import { isMobileApp } from "../ui";
import { fromBase64 } from "./service/bytes";

/** Of a picture that is opened. Unpacked it takes 3 bytes or more for each pixel, and a phone has less room. */
export const MAX_MEGAPIXELS = isMobileApp ? 60 : 200;

interface Picture {
  type: "image/jpeg" | "image/png" | "image/webp" | "image/gif";
  bytes: Uint8Array;
}

/** By what it is and not by its name. */
function typeOf(bytes: Uint8Array): Picture["type"] | undefined {
  if (starts(bytes, 0, "\xff\xd8\xff")) return "image/jpeg";
  if (starts(bytes, 0, "\x89PNG\r\n\x1a\n")) return "image/png";
  if (starts(bytes, 0, "RIFF") && starts(bytes, 8, "WEBP")) return "image/webp";
  if (starts(bytes, 0, "GIF87a") || starts(bytes, 0, "GIF89a")) return "image/gif";
  return undefined;
}

/** The picture without its metadata. `undefined` for another kind of file, throws for a damaged one. */
export function withoutMetadata(bytes: Uint8Array): Picture | undefined {
  const type = typeOf(bytes);
  return type && { type, bytes: { "image/jpeg": jpeg, "image/png": png, "image/webp": webp, "image/gif": gif }[type](bytes) };
}

/** Whether the picture says a size that may be opened here. Nothing is unpacked to find out. */
export function canShow(dataUrl: string): boolean {
  const data = dataUrl.slice(dataUrl.indexOf(",") + 1);
  // The size is near the start, but for a JPEG with much before it.
  for (const length of [4096, 1 << 20, data.length]) {
    try {
      const bytes = fromBase64(data.slice(0, length));
      const type = typeOf(bytes);
      if (!type) return false;
      return fits({ type, bytes });
    } catch {
      // Not in this much of it.
    }
  }
  return false;
}

/** The width and height that the picture's own data says, before it is turned. Throws when it says none. */
export function sidesOf(picture: Picture): [number, number] {
  const sides = saidSidesOf(picture);
  // A JPEG may say 0 and give its height later.
  if (sides.includes(0)) damaged();
  return sides;
}

function saidSidesOf({ type, bytes }: Picture): [number, number] {
  const data = view(bytes);
  switch (type) {
    case "image/png": return [data.getUint32(16), data.getUint32(20)];
    case "image/gif": return [data.getUint16(6, true), data.getUint16(8, true)];
    case "image/webp": {
      const kind = ascii(bytes, 12, 4);
      const upTo14Bits = (at: number) => data.getUint16(at, true) & 0x3fff;
      if (kind === "VP8 ") return [upTo14Bits(26), upTo14Bits(28)];
      if (kind === "VP8L") return [upTo14Bits(21) + 1, (data.getUint32(21, true) >>> 14 & 0x3fff) + 1];
      return [(data.getUint32(24, true) & 0xffffff) + 1, (data.getUint32(26, true) >>> 8) + 1];
    }
    case "image/jpeg": {
      const at = frameOf(bytes);
      return [data.getUint16(at + 7), data.getUint16(at + 5)];
    }
  }
}

/** Where the segment begins that describes a JPEG. */
function frameOf(bytes: Uint8Array): number {
  for (let at = 2; ; at += 2 + view(bytes).getUint16(at + 2)) {
    const marker = take(bytes, at, 10)[1]!;
    // The others of these numbers hold tables.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return at;
    if (marker === 0xda) damaged();
  }
}

/**
 * Whether there is room to open the picture, by what it says of itself. A
 * progressive JPEG is kept twice until its end: as pixels of 3 bytes, and as 2
 * bytes for each sample of each colour.
 */
export function fits(picture: Picture): boolean {
  const { type, bytes } = picture;
  const [width, height] = sidesOf(picture);
  let bytesPerPixel = 3;
  if (type === "image/jpeg") {
    const at = frameOf(bytes);
    if ([0xc2, 0xc6, 0xca, 0xce].includes(bytes[at + 1]!)) {
      const colours = take(bytes, at + 10, bytes[at + 9]! * 3);
      const samples = Array.from({ length: bytes[at + 9]! }, (_, index) => [colours[index * 3 + 1]! >> 4, colours[index * 3 + 1]! & 15] as const);
      const most = Math.max(...samples.map(([across]) => across)) * Math.max(...samples.map(([, down]) => down));
      bytesPerPixel += 2 * samples.reduce((sum, [across, down]) => sum + across * down, 0) / most;
    }
  }
  return width * height * bytesPerPixel <= MAX_MEGAPIXELS * 3e6;
}

/** HEIC and its relatives: an `ftyp` box with one of their brands. */
export const isHeic = (bytes: Uint8Array) => starts(bytes, 4, "ftyp") && /^(hei[cfsmx]|hev[cmsx]|mif1|msf1)$/.test(ascii(bytes, 8, 4));

const ascii = (bytes: Uint8Array, at: number, length: number) => String.fromCharCode(...bytes.subarray(at, at + length));
const starts = (bytes: Uint8Array, at: number, text: string) => ascii(bytes, at, text.length) === text;
const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

function damaged(): never {
  throw new Error("damaged image");
}

/** The next `length` bytes, all of them. */
function take(bytes: Uint8Array, at: number, length: number): Uint8Array {
  if (at + length > bytes.length) damaged();
  return bytes.subarray(at, at + length);
}

function join(parts: readonly Uint8Array[]): Uint8Array {
  const all = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
}

// Exif: a small TIFF file.

const ORIENTATION = 0x0112;
const EXIF = Uint8Array.from("Exif\0\0", (letter) => letter.charCodeAt(0));

/** How the picture is turned, 2 to 8. `undefined` for upright, or when it cannot be read. */
function orientationOf(tiff: Uint8Array): number | undefined {
  if (tiff.length < 14) return undefined;
  const little = starts(tiff, 0, "II");
  if (!little && !starts(tiff, 0, "MM")) return undefined;
  const data = view(tiff);
  const start = data.getUint32(4, little);
  if (start + 2 > tiff.length) return undefined;
  const count = data.getUint16(start, little);
  for (let at = start + 2; at < start + 2 + count * 12 && at + 12 <= tiff.length; at += 12) {
    if (data.getUint16(at, little) !== ORIENTATION) continue;
    const value = data.getUint16(at + 8, little);
    return value >= 2 && value <= 8 ? value : undefined;
  }
  return undefined;
}

/** An Exif block that says nothing else. */
const turned = (orientation: number) => Uint8Array.of(
  0x4d, 0x4d, 0, 42, 0, 0, 0, 8, // big-endian, the only directory at 8
  0, 1, ORIENTATION >> 8, ORIENTATION & 255, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0,
  0, 0, 0, 0,
);

// JPEG: segments, then the picture's data up to a marker, and again.

/** Of the application segments, the size of JFIF, colour profiles and how Adobe stores colours. */
const JPEG_KEPT: Readonly<Record<number, string>> = { 0xe0: "JFIF\0", 0xe2: "ICC_PROFILE\0", 0xee: "Adobe" };

function jpeg(bytes: Uint8Array): Uint8Array {
  const kept: Uint8Array[] = [];
  let orientation: number | undefined;
  let at = 2;
  for (;;) {
    const [mark, marker] = take(bytes, at, 2);
    if (mark !== 0xff) damaged();
    if (marker === 0xff) { at += 1; continue; }
    // What a phone appends is left out: a film, or a second picture with metadata of its own.
    if (marker === 0xd9) break;
    const segment = take(bytes, at, 2 + view(take(bytes, at, 4)).getUint16(2));
    if (segment.length < 4) damaged();
    at += segment.length;
    if ((marker! >= 0xe0 && marker! <= 0xef) || marker === 0xfe) {
      if (marker === 0xe1 && starts(segment, 4, "Exif\0")) orientation ??= orientationOf(segment.subarray(10));
      const name = JPEG_KEPT[marker!];
      // JFIF may hold a small copy of the picture, after its 18 bytes.
      if (name && starts(segment, 4, name)) kept.push(marker === 0xe0 ? Uint8Array.of(0xff, 0xe0, 0, 16, ...take(segment, 4, 12), 0, 0) : segment);
      continue;
    }
    kept.push(segment);
    if (marker !== 0xda) continue;
    const start = at;
    // In the data, 0xff is followed by 0 or by a restart marker. A picture cut off here still shows.
    while (at + 1 < bytes.length && !(bytes[at] === 0xff && bytes[at + 1] !== 0 && !(bytes[at + 1]! >= 0xd0 && bytes[at + 1]! <= 0xd7))) at += 1;
    kept.push(bytes.subarray(start, at));
    if (at + 1 >= bytes.length) break;
  }
  const exif = orientation === undefined ? [] : [Uint8Array.of(0xff, 0xe1, 0, 2 + EXIF.length + 26), EXIF, turned(orientation)];
  // JFIF asks to be the first segment.
  const first = kept[0]?.[1] === 0xe0 ? 1 : 0;
  return join([Uint8Array.of(0xff, 0xd8), ...kept.slice(0, first), ...exif, ...kept.slice(first), Uint8Array.of(0xff, 0xd9)]);
}

// PNG: chunks of length, name, data and checksum. A capital first letter marks those a picture cannot be shown without.

const PNG_KEPT = new Set(["tRNS", "gAMA", "cHRM", "sRGB", "iCCP", "cICP", "mDCV", "cLLI", "sBIT", "bKGD", "pHYs", "acTL", "fcTL", "fdAT"]);

function crc32(bytes: Uint8Array): number {
  let crc = -1;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = crc >>> 1 ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return ~crc >>> 0;
}

function pngChunk(name: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  view(chunk).setUint32(0, data.length);
  chunk.set(Uint8Array.from(name, (letter) => letter.charCodeAt(0)), 4);
  chunk.set(data, 8);
  view(chunk).setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)));
  return chunk;
}

function png(bytes: Uint8Array): Uint8Array {
  const kept = [bytes.subarray(0, 8)];
  for (let at = 8; ;) {
    const chunk = take(bytes, at, 12 + view(take(bytes, at, 8)).getUint32(0));
    const name = ascii(chunk, 4, 4);
    at += chunk.length;
    if (name === "eXIf") {
      const orientation = orientationOf(chunk.subarray(8, -4));
      if (orientation) kept.push(pngChunk(name, turned(orientation)));
    } else if (/^[A-Z]/.test(name) || PNG_KEPT.has(name)) kept.push(chunk);
    if (name === "IEND") return join(kept);
  }
}

// WebP: chunks of name, length and data, padded to even lengths.

const WEBP_KEPT = new Set(["VP8X", "VP8 ", "VP8L", "ALPH", "ANIM", "ANMF", "ICCP"]);
const [EXIF_FLAG, XMP_FLAG] = [0x08, 0x04];

function webp(bytes: Uint8Array): Uint8Array {
  const end = 8 + view(take(bytes, 0, 12)).getUint32(4, true);
  if (end > bytes.length) damaged();
  const kept: Uint8Array[] = [];
  let orientation: number | undefined;
  for (let at = 12; at + 8 <= end;) {
    const length = view(bytes).getUint32(at + 4, true);
    const chunk = take(bytes, at, 8 + length);
    const name = ascii(chunk, 0, 4);
    at += chunk.length + (length & 1);
    if (name === "EXIF") {
      const data = chunk.subarray(8);
      orientation = orientationOf(starts(data, 0, "Exif\0\0") ? data.subarray(6) : data);
    } else if (WEBP_KEPT.has(name)) kept.push(chunk.slice(), new Uint8Array(length & 1));
  }
  const head = kept[0];
  if (!head) damaged();
  if (starts(head, 0, "VP8X")) {
    head[8] = head[8]! & ~(EXIF_FLAG | XMP_FLAG);
    if (orientation) {
      const exif = turned(orientation);
      head[8]! |= EXIF_FLAG;
      kept.push(Uint8Array.of(0x45, 0x58, 0x49, 0x46, exif.length, 0, 0, 0), exif);
    }
  }
  const picture = join([bytes.subarray(0, 12), ...kept]);
  view(picture).setUint32(4, picture.length - 8, true);
  return picture;
}

// GIF: blocks after the colours. Comments, text and the data of applications go, but for how often it plays.

function gif(bytes: Uint8Array): Uint8Array {
  const colours = (flags: number) => flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0;
  /** Behind the parts of a block, each with its length before it. */
  const behindParts = (at: number) => {
    for (;;) {
      const length = take(bytes, at, 1)[0]!;
      at += 1 + length;
      if (!length) return at;
    }
  };
  let at = 13 + colours(take(bytes, 0, 13)[10]!);
  const kept = [take(bytes, 0, at)];
  for (;;) {
    const start = at;
    const kind = take(bytes, at, 1)[0];
    if (kind === 0x3b) return join([...kept, Uint8Array.of(0x3b)]);
    if (kind === 0x2c) at = behindParts(at + 10 + colours(take(bytes, at, 10)[9]!) + 1);
    else if (kind === 0x21) at = behindParts(at + 2);
    else damaged();
    const block = take(bytes, start, at - start);
    const loops = kind === 0x21 && block[1] === 0xff && (starts(block, 3, "NETSCAPE2.0") || starts(block, 3, "ANIMEXTS1.0"));
    if (kind === 0x2c || block[1] === 0xf9 || loops) kept.push(block);
  }
}
