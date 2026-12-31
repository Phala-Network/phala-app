// A link to a shared chat: `<page>/#1<secret>`. All else is made from the secret, which
// browsers send to nobody, as it stands after `#`. SPEC.md of services/chat has the forms.
import { type Bytes, fromBase64Url, randomBytes, toBase64Url, toHex, utf8 } from "../service/bytes";

export const SECRET = 32;
const NONCE = 12;
const VERSION = 1;

export const newSecret = () => randomBytes(SECRET);

export const linkOf = (page: string, secret: Bytes) => `${page}/#${VERSION}${toBase64Url(secret)}`;

/** The secret of the address opened. Nothing when it is not whole. */
export function secretOf(address: string): Bytes | undefined {
  const [, encoded] = /^#1([A-Za-z0-9_-]{43})$/.exec(new URL(address).hash) ?? [];
  if (!encoded) return undefined;
  const secret = fromBase64Url(encoded);
  // The last letter has two bits that mean nothing. Any other than the usual one is a mistake.
  return toBase64Url(secret) === encoded ? secret : undefined;
}

const hkdf = (info: string) => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: utf8(info) });

/** What the service knows the copy by, and the key that it never gets. */
async function openLink(secret: Bytes) {
  const base = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits", "deriveKey"]);
  const name = new Uint8Array(await crypto.subtle.deriveBits(hkdf("phala-chat share id v1"), base, 128));
  // The form of a random UUID.
  name[6] = name[6]! & 0x0f | 0x40;
  name[8] = name[8]! & 0x3f | 0x80;
  const id = toHex(name).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
  const key = await crypto.subtle.deriveKey(hkdf("phala-chat share key v1"), base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  return { id, key };
}

export const shareId = async (secret: Bytes) => (await openLink(secret)).id;

const bound = (id: string) => utf8(JSON.stringify({ share: id, v: VERSION }));

/** Version 1, a nonce, and AES-256-GCM bound to the id. The key seals this one copy and nothing else. */
export async function sealCopy(secret: Bytes, copy: Bytes): Promise<{ id: string; sealed: Bytes }> {
  const { id, key } = await openLink(secret);
  const nonce = randomBytes(NONCE);
  const content = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: bound(id) }, key, copy));
  const sealed = new Uint8Array(1 + NONCE + content.length);
  sealed[0] = VERSION;
  sealed.set(nonce, 1);
  sealed.set(content, 1 + NONCE);
  return { id, sealed };
}

/** Throws when it was sealed for another link, or changed. */
export async function openCopy(secret: Bytes, sealed: Bytes): Promise<Bytes> {
  if (sealed[0] !== VERSION) throw new Error("Not a copy of this version.");
  const { id, key } = await openLink(secret);
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.slice(1, 1 + NONCE), additionalData: bound(id) }, key, sealed.subarray(1 + NONCE)));
}
