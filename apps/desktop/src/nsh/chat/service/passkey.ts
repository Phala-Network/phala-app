// Passkeys that open the account key: WebAuthn's PRF extension gives the same
// secret for the same passkey on every device it is synced to. The record is that
// of `@tinfoilsh/passkey-kit` 0.5, described at `KeyWrap` in openapi.yaml.
import { type Bytes, fromBase64Url, randomBytes, toBase64Url } from "./bytes";
import { type KeyWrap, unwrapAccountKey, wrapAccountKey } from "./keys";
import { parsed } from "./recovery";
import type { Vault } from "./vaults";

const REMOVAL = "tinfoil-passkey-kit-removal-v1";
const TIME_LIMIT = 5 * 60_000;

/** The user closed the system's window, or the passkey does not have what is needed. */
export class PasskeyRefused extends Error {}

export async function canUsePasskeys(): Promise<boolean> {
  if (typeof PublicKeyCredential === "undefined") return false;
  const known = await PublicKeyCredential.getClientCapabilities?.().catch(() => undefined);
  return known?.["extension:prf"] ?? await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().catch(() => false);
}

/** Where the passkey belongs: the page's own host, never a parent domain. */
const site = () => location.hostname;

/** Some password managers give a plain array. */
function outputOf(credential: PublicKeyCredential): Bytes | undefined {
  const first = credential.getClientExtensionResults().prf?.results?.first as BufferSource | number[] | undefined;
  if (!first) return undefined;
  const bytes = Array.isArray(first) ? Uint8Array.from(first)
    : ArrayBuffer.isView(first) ? Uint8Array.from(new Uint8Array(first.buffer, first.byteOffset, first.byteLength)) : new Uint8Array(first);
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

/** Asks for one of these passkeys, each with the salt of its own secret. */
const askFor = (salts: ReadonlyMap<string, Bytes>) => asked(navigator.credentials.get({
  publicKey: {
    challenge: randomBytes(32), rpId: site(), userVerification: "required", timeout: TIME_LIMIT,
    allowCredentials: [...salts.keys()].map((id) => ({ type: "public-key", id: fromBase64Url(id) })),
    extensions: { prf: { evalByCredential: Object.fromEntries([...salts].map(([id, first]) => [id, { first }])) } },
  },
}));

/** Makes a passkey and wraps the account key with it. `name` is what the user sees in their password manager. */
export async function wrapWithPasskey(vault: string, name: string, raw: Bytes): Promise<KeyWrap> {
  const salt = randomBytes(32);
  const info = randomBytes(32);
  const made = await asked(navigator.credentials.create({
    publicKey: {
      challenge: randomBytes(32), rp: { id: site(), name: "Phala Chat" },
      // One for each vault: a passkey for the same user would replace the other vault's.
      user: { id: new TextEncoder().encode(vault), name, displayName: name },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
      timeout: TIME_LIMIT, extensions: { prf: { eval: { first: salt } } },
    },
  }));
  const credentialId = toBase64Url(new Uint8Array(made.rawId));
  // Many give the secret only when the passkey is used.
  const secret = outputOf(made) ?? outputOf(await askFor(new Map([[credentialId, salt]])));
  if (!secret) throw new PasskeyRefused("This passkey cannot protect a key.");
  const { removalVerifier, ...wrapped } = await wrapAccountKey({ secret, info, removalInfo: REMOVAL }, raw);
  return {
    id: crypto.randomUUID(), kind: "passkey", removal_verifier: removalVerifier,
    wrapped: JSON.stringify({
      version: 1, profile: { version: 1, relyingPartyId: site(), prfSalt: toBase64Url(salt), hkdfInfo: toBase64Url(info) }, credentialId, ...wrapped,
    }),
  };
}

interface PasskeyRecord {
  profile: { prfSalt: string; hkdfInfo: string };
  credentialId: string;
  kekIvHex: string;
  wrappedKeyHex: string;
}

function passkeyOf({ kind, wrapped }: KeyWrap): PasskeyRecord | undefined {
  const record = kind === "passkey" ? parsed(wrapped) : undefined;
  const { profile, credentialId } = record ?? {};
  const read = record?.version === 1 && profile?.version === 1 && profile.relyingPartyId === site()
    && [credentialId, profile.prfSalt, profile.hkdfInfo].every((text) => typeof text === "string" && /^[\w-]+$/.test(text));
  return read ? record as PasskeyRecord : undefined;
}

export const hasPasskey = (vaults: readonly Vault[]) => vaults.some(({ wraps }) => wraps.some(passkeyOf));

/** Asks once for any passkey of these vaults. Tells what opens the account key of the vaults it is for. */
export async function askPasskey(vaults: readonly Vault[]): Promise<(vault: Vault) => Promise<Bytes | undefined>> {
  const records = vaults.flatMap(({ wraps }) => wraps.flatMap((wrap) => passkeyOf(wrap) ?? []));
  const used = await askFor(new Map(records.map(({ credentialId, profile }) => [credentialId, fromBase64Url(profile.prfSalt)])));
  const id = toBase64Url(new Uint8Array(used.rawId));
  const secret = outputOf(used);
  if (!secret) throw new PasskeyRefused("This passkey cannot protect a key.");
  return async ({ wraps }) => {
    for (const wrap of wraps) {
      const record = passkeyOf(wrap);
      if (record?.credentialId !== id) continue;
      const raw = await unwrapAccountKey({ secret, info: fromBase64Url(record.profile.hkdfInfo) }, record);
      if (raw) return raw;
    }
    return undefined;
  };
}
