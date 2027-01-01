// A passkey of the tests, in place of the browser's.
import { fromBase64Url } from "./bytes";

type Question = { publicKey: { rpId?: string; allowCredentials: { id: ArrayBuffer }[]; extensions: { prf: { evalByCredential: Record<string, { first: Uint8Array; second?: Uint8Array }> } } } };

/** The device has the passkey `own`, which gives one secret for each salt. Gives up after so many questions. */
export function passkeyOnDevice(own: string, secret: (salt: Uint8Array) => Promise<ArrayBuffer>, { patience = Infinity, two = true } = {}) {
  const questions: number[] = [];
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { credentials: { async get({ publicKey }: Question) {
    if (publicKey.allowCredentials.length > 64) throw new RangeError("Too many.");
    const { first, second } = publicKey.extensions.prf.evalByCredential[own]!;
    if (questions.push(second ? 2 : 1) > patience) throw new Error("Closed.");
    const results = { first: await secret(first), second: two && second && await secret(second) };
    return { rawId: fromBase64Url(own).buffer, getClientExtensionResults: () => ({ prf: { results } }) };
  } } } });
  return { questions };
}
