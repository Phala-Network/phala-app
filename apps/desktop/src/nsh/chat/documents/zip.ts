// Reads single files out of a zip file, with limits on everything it can claim about itself.
import { inflateRaw } from "zlib";
import { DocumentError } from "./document";

const MAX_ENTRIES = 50_000;

export interface Zip {
  names: readonly string[];
  duplicate: boolean;
  /** A file, unpacked, or nothing when there is none of this name. Throws for one of more than `most` bytes. */
  read: (path: string, most?: number) => Promise<Uint8Array | undefined>;
}

/** Throws a `DocumentError`. All that is read may take up `left` bytes, unpacked. */
export function openZip(file: Uint8Array, left: number): Zip {
  let duplicate = false;
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const entries = new Map<string, { method: number; packed: number; at: number }>();
  try {
    let end = file.length - 22;
    while (view.getUint32(end, true) !== 0x06054b50) if (--end < file.length - 22 - 0xffff) throw new RangeError();
    const count = view.getUint16(end + 10, true);
    if (count > MAX_ENTRIES) throw new DocumentError("unpacked");
    let at = view.getUint32(end + 16, true);
    for (let index = 0; index < count; index++) {
      if (view.getUint32(at, true) !== 0x02014b50) throw new RangeError();
      const name = view.getUint16(at + 28, true);
      const path = new TextDecoder().decode(file.subarray(at + 46, at + 46 + name));
      duplicate ||= entries.has(path);
      entries.set(path, {
        method: view.getUint16(at + 10, true), packed: view.getUint32(at + 20, true), at: view.getUint32(at + 42, true),
      });
      at += 46 + name + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    }
  } catch (error) {
    throw error instanceof DocumentError ? error : new DocumentError("damaged");
  }
  return {
    names: [...entries.keys()], duplicate,
    async read(path, most = left) {
      const entry = entries.get(path);
      if (!entry) return undefined;
      if (left <= 0) throw new DocumentError("unpacked");
      let bytes: Uint8Array;
      try {
        if (view.getUint32(entry.at, true) !== 0x04034b50 || (entry.method !== 0 && entry.method !== 8)) throw new DocumentError("damaged");
        const start = entry.at + 30 + view.getUint16(entry.at + 26, true) + view.getUint16(entry.at + 28, true);
        const packed = file.subarray(start, start + entry.packed);
        bytes = entry.method === 0 ? packed : await inflate(packed, Math.max(1, Math.min(left, most)));
      } catch (error) {
        throw new DocumentError(error instanceof RangeError && /length|large|limit|buffer/i.test(error.message) ? "unpacked" : "damaged");
      }
      left -= bytes.length;
      if (left < 0 || bytes.length > most) throw new DocumentError("unpacked");
      return bytes;
    },
  };
}

const inflate = (packed: Uint8Array, maxOutputLength: number) => new Promise<Uint8Array>((resolve, reject) =>
  inflateRaw(packed, { maxOutputLength }, (error, bytes) => error ? reject(error) : resolve(bytes)));
