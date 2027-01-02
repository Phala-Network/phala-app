// Writes a zip file of texts: a Word file is one.
import { deflateRawSync } from "zlib";
import { type Bytes, utf8 } from "../service/bytes";

const TABLE = Uint32Array.from({ length: 256 }, (_, byte) => {
  let value = byte;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value;
});
function crc32(bytes: Uint8Array): number {
  let sum = 0xffffffff;
  for (const byte of bytes) sum = TABLE[(sum ^ byte) & 0xff]! ^ (sum >>> 8);
  return (sum ^ 0xffffffff) >>> 0;
}

/** January 1, 1980: when it was made is nobody's business. */
const DAY = 0x21;

export function writeZip(parts: Readonly<Record<string, string>>): Bytes {
  const files: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let at = 0;
  for (const [path, text] of Object.entries(parts)) {
    const [name, content] = [utf8(path), utf8(text)];
    const packed = deflateRawSync(content);
    /** What both headers say of it, from the version on. */
    const about = (view: DataView, from: number) => {
      view.setUint16(from, 20, true);
      view.setUint16(from + 4, 8, true);
      view.setUint16(from + 8, DAY, true);
      view.setUint32(from + 10, crc32(content), true);
      view.setUint32(from + 14, packed.length, true);
      view.setUint32(from + 18, content.length, true);
      view.setUint16(from + 22, name.length, true);
    };
    const local = new DataView(new ArrayBuffer(30)), entry = new DataView(new ArrayBuffer(46));
    local.setUint32(0, 0x04034b50, true);
    about(local, 4);
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(4, 20, true);
    about(entry, 6);
    entry.setUint32(42, at, true);
    files.push(new Uint8Array(local.buffer), name, packed);
    directory.push(new Uint8Array(entry.buffer), name);
    at += 30 + name.length + packed.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length / 3, true);
  end.setUint16(10, files.length / 3, true);
  end.setUint32(12, directory.reduce((sum, { length }) => sum + length, 0), true);
  end.setUint32(16, at, true);
  const all = [...files, ...directory, new Uint8Array(end.buffer)];
  const whole = new Uint8Array(all.reduce((sum, { length }) => sum + length, 0));
  let to = 0;
  for (const chunk of all) { whole.set(chunk, to); to += chunk.length; }
  return whole;
}
