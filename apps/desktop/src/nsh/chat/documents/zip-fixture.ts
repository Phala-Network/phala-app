// Zip files for the tests.
import { deflateRawSync } from "zlib";

const encode = (text: string) => new TextEncoder().encode(text);

/** A zip file with these parts, or with `claimed` entries as its directory says. */
export const zip = (parts: Record<string, string>, claimed?: number): Uint8Array =>
  zipOf(Object.fromEntries(Object.entries(parts).map(([path, text]) => [path, encode(text)])), claimed);

export function zipOf(parts: Record<string, Uint8Array>, claimed?: number): Uint8Array {
  const chunks: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let at = 0;
  for (const [path, content] of Object.entries(parts)) {
    const name = encode(path);
    const packed = deflateRawSync(content);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(26, name.length, true);
    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(10, 8, true);
    entry.setUint32(20, packed.length, true);
    entry.setUint16(28, name.length, true);
    entry.setUint32(42, at, true);
    chunks.push(new Uint8Array(local.buffer), name, packed);
    directory.push(new Uint8Array(entry.buffer), name);
    at += 30 + name.length + packed.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(10, claimed ?? Object.keys(parts).length, true);
  end.setUint32(16, at, true);
  return Uint8Array.from([...chunks, ...directory, new Uint8Array(end.buffer)].flatMap((chunk) => [...chunk]));
}
