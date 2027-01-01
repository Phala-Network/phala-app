// The recovery code: 128 random bits that open the account key on any device.
import { type Bytes, randomBytes } from "./bytes";
import { type KeyWrap, unwrapAccountKey, wrapAccountKey, type Wrapping } from "./keys";

/** Crockford's base 32: no I, L, O or U, so a code survives being read out and written down. */
const LETTERS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const BYTES = 16;
/** 26 letters hold 130 bits; the last 2 are zero. */
const LENGTH = 26;

export const newRecoveryCode = () => format(randomBytes(BYTES));

function format(bytes: Bytes): string {
  const bits = Array.from(bytes, (byte) => byte.toString(2).padStart(8, "0")).join("").padEnd(LENGTH * 5, "0");
  const letters = bits.match(/.{5}/g)!.map((five) => LETTERS[Number.parseInt(five, 2)]).join("");
  return letters.replace(/(.{5})(?=.{5})/g, "$1-");
}

const lettersOf = (text: string) => text.toUpperCase().replace(/[\s-]/g, "").replaceAll("O", "0").replace(/[IL]/g, "1");

/** Whether it has the length and the letters of a code. More is not told of one that opens nothing. */
export const hasCodeForm = (text: string) => new RegExp(`^[${LETTERS}]{${LENGTH}}$`).test(lettersOf(text));

/** Takes what people make of a code: small letters, spaces, O for 0. Nothing for what cannot be one. */
export function readRecoveryCode(text: string): Bytes | undefined {
  const letters = lettersOf(text);
  if (letters.length !== LENGTH) return undefined;
  const values = Array.from(letters, (letter) => LETTERS.indexOf(letter));
  if (values.includes(-1) || values.at(-1)! & 3) return undefined;
  const bits = values.map((value) => value.toString(2).padStart(5, "0")).join("");
  return Uint8Array.from({ length: BYTES }, (_, at) => Number.parseInt(bits.slice(at * 8, at * 8 + 8), 2));
}

/** Bound to the vault, so that a wrap copied into another one opens nothing there. */
const wrapping = (secret: Bytes, vault: string): Wrapping =>
  ({ secret, info: `phala-chat recovery v1|${vault}`, removalInfo: "phala-chat recovery removal v1" });

export async function wrapWithCode(code: string, vault: string, raw: Bytes): Promise<KeyWrap> {
  const { removalVerifier, ...wrapped } = await wrapAccountKey(wrapping(readRecoveryCode(code)!, vault), raw);
  return { id: crypto.randomUUID(), kind: "recovery", wrapped: JSON.stringify({ version: 1, ...wrapped }), removal_verifier: removalVerifier };
}

export async function openWithCode(secret: Bytes, vault: string, wraps: readonly KeyWrap[]): Promise<Bytes | undefined> {
  for (const { kind, wrapped } of wraps) {
    if (kind !== "recovery") continue;
    const record = parsed(wrapped);
    const raw = record?.version === 1 ? await unwrapAccountKey(wrapping(secret, vault), record) : undefined;
    if (raw) return raw;
  }
  return undefined;
}

/** A wrap's record, which anybody with the sign-in may have written. */
export function parsed(wrapped: string): Record<string, any> | undefined {
  try {
    const record = JSON.parse(wrapped);
    return typeof record === "object" && record ? record : undefined;
  } catch {
    return undefined;
  }
}
