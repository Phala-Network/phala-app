import { expect, test } from "nsh/test";
import { fromBase64Url, toBase64, toBase64Url } from "./bytes";
import { newAccountKey, wrapAccountKey } from "./keys";
import { PasskeyRefused, passkeysOf } from "./passkey";
import type { Vault } from "./vaults";

const SITE = "chat.test";
const OWN = toBase64Url(new Uint8Array(16).fill(7));
type Question = { publicKey: { allowCredentials: { id: ArrayBuffer }[]; extensions: { prf: { evalByCredential: Record<string, { first: Uint8Array; second?: Uint8Array }> } } } };

/** A passkey like the user's own: one secret for each salt. Gives up after so many questions. */
function device({ patience = Infinity, two = true } = {}) {
  const secret = async (salt: Uint8Array) => crypto.subtle.digest("SHA-256", Uint8Array.from([1, 2, 3, ...salt]));
  const questions: number[] = [];
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { credentials: { async get({ publicKey }: Question) {
    if (publicKey.allowCredentials.length > 64) throw new RangeError("Too many.");
    const { first, second } = publicKey.extensions.prf.evalByCredential[OWN]!;
    if (questions.push(second ? 2 : 1) > patience) throw new Error("Closed.");
    const results = { first: await secret(first), second: two && second && await secret(second) };
    return { rawId: fromBase64Url(OWN).buffer, getClientExtensionResults: () => ({ prf: { results } }) };
  } } } });
  return { questions, secret };
}

const day = (at: number) => `2026-12-${String(at).padStart(2, "0")}`;
const vaultOf = (at: number, ...records: object[]): Vault => ({
  id: `v${at}`, createdOn: day(at), usedOn: day(at), keyVersion: 1, wraps: records.map((record, index) => ({ id: `w${index}`, kind: "passkey" as const, wrapped: JSON.stringify(record), removal_verifier: "" })),
});
const recordOf = (salt: Uint8Array, more: object = {}, credentialId = OWN) =>
  ({ version: 1, profile: { version: 1, relyingPartyId: SITE, prfSalt: toBase64Url(salt), hkdfInfo: toBase64Url(new Uint8Array(32)) }, credentialId, ...more });

test("vaults that somebody else made with the user's passkey and other salts do not keep the user's own shut", async () => {
  const salt = new Uint8Array(32).fill(1);
  const raw = newAccountKey();
  const foreign = Array.from({ length: 4 }, (_, at) => recordOf(new Uint8Array(32).fill(at + 10), { kekIvHex: "00", wrappedKeyHex: "00" }));
  const spoiled = [
    recordOf(salt, {}, ""), recordOf(salt, {}, "a"), recordOf(new Uint8Array(3)), { ...recordOf(salt), profile: null },
    ...Array.from({ length: 70 }, (_, at) => recordOf(salt, {}, toBase64Url(new Uint8Array(16).fill(at + 100)))),
  ];
  for (const two of [true, false]) {
    const { questions, secret } = device({ two });
    const wrapped = await wrapAccountKey({ secret: new Uint8Array(await secret(salt)), info: new Uint8Array(32), removalInfo: "" }, raw);
    const own = (at: number) => vaultOf(at, recordOf(salt, wrapped));
    const open = async (vaults: Vault[]) => {
      questions.length = 0;
      const opener = await passkeysOf(SITE).ask(vaults);
      do {
        for (const vault of vaults) {
          const found = await opener.open(vault);
          if (found) return [vault.id, toBase64(found) === toBase64(raw)];
        }
      } while (await opener.next());
      return undefined;
    };
    // The oldest first: one question is enough.
    expect(await open([own(1), vaultOf(2, ...foreign), vaultOf(3, ...spoiled)])).toEqual(["v1", true]);
    expect(questions).toEqual([2]);
    // Nor does it take more of them when the others come first and have many.
    expect(await open([vaultOf(1, ...spoiled), vaultOf(2, ...foreign), own(3)])).toEqual(["v3", true]);
    expect(questions).toEqual(two ? [2] : [2, 2]);
    expect(await open([vaultOf(1, ...foreign), vaultOf(2, ...foreign.slice(1)), own(3)])).toEqual(["v3", true]);
    expect(questions).toEqual(two ? [2, 2] : [2, 2, 2]);
    expect(await open([vaultOf(1, ...foreign)])).toBe(undefined);
    expect(questions).toEqual(two ? [2, 2] : [2, 2, 2, 1]);
  }
  device({ patience: 1 });
  const opener = await passkeysOf(SITE).ask([vaultOf(1, ...foreign)]);
  expect(await opener.next().catch((error) => error instanceof PasskeyRefused)).toBe(true);
});
