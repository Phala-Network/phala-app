// Passkeys that open the account key: WebAuthn's PRF extension gives the same
// secret for the same passkey on every device it is synced to. The record is that
// of `@tinfoilsh/passkey-kit` 0.5, described at `KeyWrap` in openapi.yaml.
import { type Bytes, fromBase64Url, randomBytes, toBase64Url } from "./bytes";
import { type KeyWrap, unwrapAccountKey, wrapAccountKey } from "./keys";
import { parsed } from "./recovery";
import type { PasskeyOpener, Passkeys } from "../vault-store";
import type { Vault } from "./vaults";

const REMOVAL = "tinfoil-passkey-kit-removal-v1";
const TIME_LIMIT = 5 * 60_000;
/** What a browser takes in one question. */
const MOST_PASSKEYS = 64;

/** The user closed the system's window. */
export class PasskeyRefused extends Error {}

/** The passkey gives no secret, or not the same one each time. */
export class PasskeyUnfit extends Error {}

async function canUsePasskeys(): Promise<boolean> {
  if (typeof PublicKeyCredential === "undefined") return false;
  const known = await PublicKeyCredential.getClientCapabilities?.().catch(() => undefined);
  return known?.["extension:prf"] ?? await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().catch(() => false);
}

/** Some password managers give a plain array. */
function outputOf(credential: PublicKeyCredential, which: "first" | "second" = "first"): Bytes | undefined {
  const given = credential.getClientExtensionResults().prf?.results?.[which] as BufferSource | number[] | undefined;
  if (!given) return undefined;
  const bytes = Array.isArray(given) ? Uint8Array.from(given)
    : ArrayBuffer.isView(given) ? Uint8Array.from(new Uint8Array(given.buffer, given.byteOffset, given.byteLength)) : new Uint8Array(given);
  return bytes.length === 32 ? bytes : undefined;
}

async function asked(task: Promise<Credential | null>): Promise<PublicKeyCredential> {
  try {
    const credential = await task;
    if (credential) return credential as PublicKeyCredential;
  } catch (error) {
    throw new PasskeyRefused(String(error));
  }
  throw new PasskeyRefused("No passkey was given.");
}

/** Asks for one of these passkeys, each with the salts of up to two secrets of its own: PRF takes no more at a time. */
const askFor = (site: string, salts: ReadonlyMap<string, readonly Bytes[]>) => asked(navigator.credentials.get({
  publicKey: {
    challenge: randomBytes(32), rpId: site, userVerification: "required", timeout: TIME_LIMIT,
    allowCredentials: [...salts.keys()].map((id) => ({ type: "public-key", id: fromBase64Url(id) })),
    extensions: { prf: { evalByCredential: Object.fromEntries([...salts].map(([id, [first, second]]) => [id, { first: first!, ...(second && { second }) }])) } },
  },
}));

/** Asks the password manager to drop a passkey that opens nothing. Not all browsers can. */
const forget = (site: string, credentialId: string) =>
  PublicKeyCredential.signalUnknownCredential?.({ rpId: site, credentialId }).catch(() => {});

/**
 * Makes a passkey, uses it once, and wraps the account key with what it gave.
 * `name` is what the user sees in their password manager.
 */
async function wrapWithPasskey(site: string, vault: string, name: string, raw: Bytes): Promise<KeyWrap> {
  const salt = randomBytes(32);
  const info = randomBytes(32);
  const made = await asked(navigator.credentials.create({
    publicKey: {
      challenge: randomBytes(32), rp: { id: site, name: "Phala Chat" },
      // One for each vault: a passkey for the same user would replace the other vault's.
      user: { id: new TextEncoder().encode(vault), name, displayName: name },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
      timeout: TIME_LIMIT, extensions: { prf: { eval: { first: salt } } },
    },
  }));
  const credentialId = toBase64Url(new Uint8Array(made.rawId));
  let secret: Bytes | undefined;
  try {
    // Many give it only now, and only this shows that the passkey can be used again.
    secret = outputOf(await askFor(site, new Map([[credentialId, [salt]]])));
    const before = outputOf(made);
    if (!secret || (before && toBase64Url(before) !== toBase64Url(secret))) throw new PasskeyUnfit("This passkey cannot protect a key.");
  } catch (error) {
    void forget(site, credentialId);
    throw error;
  }
  const { removalVerifier, ...wrapped } = await wrapAccountKey({ secret, info, removalInfo: REMOVAL }, raw);
  return {
    id: crypto.randomUUID(), kind: "passkey", removal_verifier: removalVerifier,
    wrapped: JSON.stringify({
      version: 1, profile: { version: 1, relyingPartyId: site, prfSalt: toBase64Url(salt), hkdfInfo: toBase64Url(info) }, credentialId, ...wrapped,
    }),
  };
}

interface PasskeyRecord {
  credentialId: string;
  salt: string;
  info: Bytes;
  kekIvHex: string;
  wrappedKeyHex: string;
}

/** Nothing for a wrap that is no passkey's, or that no browser would take: one in a vault that somebody else made must not spoil the question for all. */
function passkeyOf(site: string, { kind, wrapped }: KeyWrap): PasskeyRecord | undefined {
  const { version, profile, credentialId, kekIvHex, wrappedKeyHex } = (kind === "passkey" && parsed(wrapped)) || {};
  if (version !== 1 || profile?.version !== 1 || profile.relyingPartyId !== site) return undefined;
  try {
    const id = fromBase64Url(credentialId);
    const salt = fromBase64Url(profile.prfSalt);
    if (!id.length || id.length > 1023 || salt.length !== 32) return undefined;
    // Written anew, so that one passkey has one name.
    return { credentialId: toBase64Url(id), salt: toBase64Url(salt), info: fromBase64Url(profile.hkdfInfo), kekIvHex, wrappedKeyHex };
  } catch {
    return undefined;
  }
}

const passkeysIn = (site: string, { wraps }: Vault) => wraps.flatMap((wrap) => passkeyOf(site, wrap) ?? []);

/**
 * Asks for any passkey of these vaults. Whoever has the sign-in can make a vault that
 * names the user's passkey with other salts, so all salts get their turn: one of each
 * vault at a time, the oldest vault's first. `next` asks for two more of them.
 */
async function askPasskey(site: string, vaults: readonly Vault[]): Promise<PasskeyOpener> {
  const all = vaults.map((vault) => passkeysIn(site, vault));
  const salts = new Map<string, Set<string>>();
  for (let turn = 0; all.some(({ length }) => length > turn); turn++) {
    for (const { [turn]: record } of all) {
      if (!record) continue;
      const known = salts.get(record.credentialId);
      if (known) known.add(record.salt);
      else if (salts.size < MOST_PASSKEYS) salts.set(record.credentialId, new Set([record.salt]));
    }
  }
  const secrets = new Map<string, Bytes | undefined>();
  const use = async (ids: readonly string[]): Promise<string> => {
    const pairs = new Map(ids.map((id) => [id, [...salts.get(id)!].filter((salt) => !secrets.has(salt)).slice(0, 2)]));
    const used = await askFor(site, new Map([...pairs].map(([id, pair]) => [id, pair.map(fromBase64Url)])));
    const id = toBase64Url(new Uint8Array(used.rawId));
    const [first, second] = pairs.get(id) ?? [];
    if (first) secrets.set(first, outputOf(used));
    // Where only one comes at a time, the other salt is asked for by itself.
    const more = outputOf(used, "second");
    if (second && more) secrets.set(second, more);
    return id;
  };
  const id = await use([...salts.keys()]);
  if (![...secrets.values()].some(Boolean)) throw new PasskeyUnfit("This passkey cannot protect a key.");
  return {
    async open(vault) {
      for (const { credentialId, salt, info, ...record } of passkeysIn(site, vault)) {
        const secret = credentialId === id ? secrets.get(salt) : undefined;
        const raw = secret && await unwrapAccountKey({ secret, info }, record);
        if (raw) return raw;
      }
      return undefined;
    },
    async next() {
      if ([...salts.get(id) ?? []].every((salt) => secrets.has(salt))) return false;
      await use([id]);
      return true;
    },
  };
}

/** `site` is where the passkeys belong: the page's own host, never a parent domain. */
export const passkeysOf = (site: string): Passkeys => ({
  usable: canUsePasskeys,
  has: (vaults) => vaults.some((vault) => passkeysIn(site, vault).length),
  ask: (vaults) => askPasskey(site, vaults),
  wrap: (vault, name, raw) => wrapWithPasskey(site, vault, name, raw),
});
