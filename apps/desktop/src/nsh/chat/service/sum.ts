// What a device and the service have of a chat, in one number each can work out: `Inventory.sum` in
// services/chat/openapi.yaml.
import { type Bytes, toHex, utf8 } from "./bytes";

/** Of a chat each record with content by its id and revision, of the list each chat by its number and the revision of the record that describes it. */
export const sumOf = (entries: Iterable<readonly [id: string, state: number | string]>): string =>
  toHex(sha256(utf8([...entries].map(([id, state]) => `${id} ${state}\n`).sort().join(""))));

const primes = (count: number) => {
  const found: number[] = [];
  for (let n = 2; found.length < count; n++) if (found.every((prime) => n % prime)) found.push(n);
  return found;
};
/** The first 32 bits of the fraction. */
const fraction = (value: number) => (value - Math.floor(value)) * 2 ** 32 | 0;
const START = primes(8).map((prime) => fraction(Math.sqrt(prime)));
const ROUNDS = primes(64).map((prime) => fraction(Math.cbrt(prime)));

/** SHA-256 as in FIPS 180-4. The browser's own only comes later, and a step of the copy may wait for nothing but the copy. */
export function sha256(content: Uint8Array): Bytes {
  const length = content.length;
  const padded = new Uint8Array(Math.ceil((length + 9) / 64) * 64);
  padded.set(content);
  padded[length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(length / 2 ** 29));
  view.setUint32(padded.length - 4, length << 3);
  const hash = Int32Array.from(START);
  const words = new Int32Array(64);
  for (let block = 0; block < padded.length; block += 64) {
    for (let at = 0; at < 16; at++) words[at] = view.getInt32(block + at * 4);
    for (let at = 16; at < 64; at++) {
      const [a, b] = [words[at - 15]!, words[at - 2]!];
      words[at] = words[at - 16]! + words[at - 7]! + ((a >>> 7 | a << 25) ^ (a >>> 18 | a << 14) ^ a >>> 3) + ((b >>> 17 | b << 15) ^ (b >>> 19 | b << 13) ^ b >>> 10);
    }
    let [a, b, c, d, e, f, g, h] = hash as unknown as [number, number, number, number, number, number, number, number];
    for (let at = 0; at < 64; at++) {
      const one = h + ((e >>> 6 | e << 26) ^ (e >>> 11 | e << 21) ^ (e >>> 25 | e << 7)) + (e & f ^ ~e & g) + ROUNDS[at]! + words[at]! | 0;
      const other = ((a >>> 2 | a << 30) ^ (a >>> 13 | a << 19) ^ (a >>> 22 | a << 10)) + (a & b ^ a & c ^ b & c) | 0;
      [h, g, f, e, d, c, b, a] = [g, f, e, d + one | 0, c, b, a, one + other | 0];
    }
    [a, b, c, d, e, f, g, h].forEach((value, at) => { hash[at]! += value; });
  }
  const result = new Uint8Array(32);
  hash.forEach((value, at) => new DataView(result.buffer).setInt32(at * 4, value));
  return result;
}
