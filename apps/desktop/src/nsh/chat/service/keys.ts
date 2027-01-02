// The account key and what is made from it. SPEC.md §2 and `KeyWrap` in
// services/chat/openapi.yaml describe the forms.
import { type Bytes, fromBase64, fromHex, randomBytes, toBase64, toHex, utf8 } from "./bytes";

const KEY = 32;
const NONCE = 12;

/** Which key of which vault. */
interface KeyPlace {
  vault: string;
  version: number;
}

/** The account key as this device uses it. No script can read it out. */
export interface AccountKey extends KeyPlace {
  key: CryptoKey;
}

export interface KeyWrap {
  id: string;
  kind: "passkey" | "recovery";
  wrapped: string;
  removal_verifier: string;
}

export const newAccountKey = () => randomBytes(KEY);

export const holdKey = async (raw: Bytes, { vault, version }: KeyPlace): Promise<AccountKey> =>
  ({ vault, version, key: await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveBits", "deriveKey"]) });

const hkdf = (info: string | Bytes, salt: Bytes = new Uint8Array()) =>
  ({ name: "HKDF", hash: "SHA-256", salt, info: typeof info === "string" ? utf8(info) : info });

const derive = async (key: CryptoKey, info: string | Bytes, salt?: Bytes): Promise<Bytes> =>
  new Uint8Array(await crypto.subtle.deriveBits(hkdf(info, salt), key, KEY * 8));

const deriveAes = (key: CryptoKey, info: string | Bytes) =>
  crypto.subtle.deriveKey(hkdf(info), key, { name: "AES-GCM", length: KEY * 8 }, false, ["encrypt", "decrypt"]);

const sha256Hex = async (bytes: Bytes) => toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));

/** Shows that this device holds the key, and reveals nothing of it. */
export async function accessSecret({ vault, version, key }: AccountKey): Promise<{ secret: string; verifier: string }> {
  const secret = await derive(key, `phala-chat access v1|${vault}|${version}`);
  return { secret: toBase64(secret), verifier: await sha256Hex(secret) };
}

/** What wraps the keys of all chats. */
const chatWraps = new WeakMap<AccountKey, Promise<CryptoKey>>();
const chatWrap = (account: AccountKey) => {
  let made = chatWraps.get(account);
  if (!made) chatWraps.set(account, made = deriveAes(account.key, chatKeyInfo(account)));
  return made;
};

const chatKeyInfo = ({ vault, version }: KeyPlace) => `phala-chat chat keys v1|${vault}|${version}`;

/** A chat key as the service keeps it: version 1, a nonce, and AES-256-GCM bound to the chat. */
export async function wrapChatKey(account: AccountKey, chat: string, chatKey: Bytes): Promise<string> {
  const nonce = randomBytes(NONCE);
  const aes = await chatWrap(account);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: utf8(chat) }, aes, chatKey));
  const whole = new Uint8Array(1 + NONCE + sealed.length);
  whole[0] = 1;
  whole.set(nonce, 1);
  whole.set(sealed, 1 + NONCE);
  return toBase64(whole);
}

/** Throws when another key, or another chat's, is behind it. */
export async function unwrapChatKey(account: AccountKey, chat: string, wrapped: string): Promise<Bytes> {
  const whole = fromBase64(wrapped);
  if (whole[0] !== 1) throw new Error("The chat's key was wrapped by a newer version.");
  const aes = await chatWrap(account);
  const nonce = whole.slice(1, 1 + NONCE);
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce, additionalData: utf8(chat) }, aes, whole.slice(1 + NONCE)));
}

/**
 * An id made from a name under the account key, or a chat's: the same on every device and each time, and nobody
 * without the key can tell what it was made from.
 */
export async function idFrom(key: AccountKey | Bytes, name: string): Promise<string> {
  const base = key instanceof Uint8Array ? await crypto.subtle.importKey("raw", key, "HKDF", false, ["deriveBits"]) : key.key;
  const bytes = (await derive(base, `phala-chat ids v1|${name}`)).slice(0, 16);
  // Version 8 of RFC 9562 is for ids that are made in a way of their own.
  const view = new DataView(bytes.buffer);
  view.setUint8(6, view.getUint8(6) & 0x0f | 0x80);
  view.setUint8(8, view.getUint8(8) & 0x3f | 0x80);
  return toHex(bytes).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

/** What a passkey or a recovery code turns into: a key for the wrap, and a secret that removes it. */
export interface Wrapping {
  secret: Bytes;
  info: string | Bytes;
  removalInfo: string;
}

interface Wrapped {
  kekIvHex: string;
  wrappedKeyHex: string;
}

/** Both kinds of wrap share this part, which is that of `@tinfoilsh/passkey-kit` 0.5. */
export async function wrapAccountKey({ secret, info, removalInfo }: Wrapping, raw: Bytes): Promise<Wrapped & { removalVerifier: string }> {
  const base = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits", "deriveKey"]);
  const nonce = randomBytes(NONCE);
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, await deriveAes(base, info), raw);
  return {
    kekIvHex: toHex(nonce), wrappedKeyHex: toHex(new Uint8Array(sealed)),
    removalVerifier: await sha256Hex(await derive(base, removalInfo, nonce)),
  };
}

/** Nothing when the secret is not the one it was wrapped with. */
export async function unwrapAccountKey({ secret, info }: Omit<Wrapping, "removalInfo">, wrapped: Partial<Wrapped>): Promise<Bytes | undefined> {
  try {
    const base = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
    const iv = fromHex(wrapped.kekIvHex!);
    const raw = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await deriveAes(base, info), fromHex(wrapped.wrappedKeyHex!)));
    return raw.length === KEY ? raw : undefined;
  } catch {
    return undefined;
  }
}
