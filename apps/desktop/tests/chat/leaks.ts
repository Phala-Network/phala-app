// Looks for keys in what a device sends. For the web app, where sent.mjs records it,
// and for the native one, where native/Sent.ts does.

export interface Note {
  /**
   * `secret`: bytes that keys are derived from; `name` is the use. `access`: an access
   * secret. `chatKey`: what a record or file is sealed with. `request`: a piece of what
   * the service opens; `name` is the request's. `content`: of a record, a file or a
   * shared copy.
   */
  kind: "secret" | "access" | "chatKey" | "request" | "content";
  name: string;
  /** One letter for each byte. */
  data: string;
}

declare global {
  // Set before `listen` runs. The data is base64.
  var sentNote: (kind: Note["kind"], data: string, name: string) => unknown;
}

/** Runs before the app's own code, in a page by its text alone. Tells `sentNote`. */
export function listen() {
  const { subtle } = crypto;
  const bytesOf = (data: BufferSource) => ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
  const note = (kind: Note["kind"], data: BufferSource, name = "") => {
    let text = "";
    for (const byte of bytesOf(data)) text += String.fromCharCode(byte);
    void globalThis.sentNote(kind, btoa(text), name);
  };
  const numbers = new WeakMap<object, string>();
  let made = 0;
  const secrets = new WeakMap<object, Uint8Array<ArrayBuffer>>();
  const derived = new WeakSet<object>();
  const hook = (name: "importKey" | "deriveBits" | "deriveKey" | "encrypt", after: (result: any, ...given: any[]) => void) => {
    const real = subtle[name].bind(subtle) as (...given: any[]) => Promise<any>;
    Object.defineProperty(subtle, name, { configurable: true, value: async (...given: any[]) => {
      const result = await real(...given);
      after(result, ...given);
      return result;
    } });
  };
  const used = ({ info }: HkdfParams, key: object) => { if (secrets.has(key)) note("secret", secrets.get(key)!, new TextDecoder().decode(info)); };
  hook("importKey", (key, _format, data, algorithm) => {
    const name = algorithm.name ?? algorithm;
    if (name === "HKDF") secrets.set(key, bytesOf(data).slice());
    // Only the sealed channel is given the bytes of such a key. The app derives its own.
    if (name === "AES-GCM") numbers.set(key, `${performance.timeOrigin}-${made++}`);
  });
  hook("deriveBits", (bits, how, key) => {
    used(how, key);
    if (new TextDecoder().decode(how.info).startsWith("phala-chat access v1|")) note("access", bits);
  });
  hook("deriveKey", (key, how, base) => { used(how, base); derived.add(key); });
  hook("encrypt", (_sealed, _how, key, content) => {
    if (numbers.has(key)) note("request", content, numbers.get(key));
    // 32 bytes are a key that is wrapped, which is how the account key gets to other devices.
    else if (derived.has(key) && content.byteLength !== 32) note("content", content);
  });
}

const base64 = (bytes: string) => btoa(bytes).replace(/=+$/, "");

/** How the bytes look in a text, wherever in a longer base64 they stand. */
function written(secret: string): string[] {
  const numbers = Array.from(secret, (letter) => letter.charCodeAt(0));
  const hex = numbers.map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return [
    secret, hex, hex.toUpperCase(), numbers.join(","),
    // Of the first and the last letters some bits belong to what is beside them.
    ...[0, 1, 2].map((before) => base64("\0".repeat(before) + secret).slice(before && before + 1, (secret.length + before) % 3 ? -1 : undefined)),
  ];
}

/** How something that was sent begins, to be read in a failed test. */
const beginning = (sent: string) => sent.replace(/[^ -~]+/g, " ").slice(0, 200);

/** The beginning of each of `sent` that holds the secret as bytes, hex, a list of numbers, base64 or base64url. */
export function findIn(sent: readonly string[], secret: string): string[] {
  const forms = written(secret);
  return sent.filter((text) => {
    const plain = text.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
    return [text, plain, plain.replaceAll("-", "+").replaceAll("_", "/")].some((one) => forms.some((form) => one.includes(form)));
  }).map(beginning);
}

export const dataOf = (notes: readonly Note[], kind: Note["kind"], use: (name: string) => boolean = () => true) =>
  [...new Set(notes.filter((note) => note.kind === kind && use(note.name)).map(({ data }) => data))];

/** What the service opens, a request in one piece. */
export function requestsOf(notes: readonly Note[]): string[] {
  const requests = new Map<string, string>();
  for (const { kind, name, data } of notes) if (kind === "request") requests.set(name, (requests.get(name) ?? "") + data);
  return [...requests.values()];
}

/** A recovery code as people write it, without the hyphens: 26 letters of 5 bits, the last 2 bits zero. */
const codeOf = (secret: string) => Array.from(secret, (letter) => letter.charCodeAt(0).toString(2).padStart(8, "0")).join("").padEnd(130, "0")
  .replace(/.{5}/g, (five) => "0123456789ABCDEFGHJKMNPQRSTVWXYZ"[Number.parseInt(five, 2)]!);

/**
 * What is wrong with what a device sent, if its `notes` name every secret that it had.
 * No account key, recovery code or secret of a passkey may be in it. Meant to be sent are
 * - the access secret: it shows that a device has the key, and tells nothing of it. A
 *   recording without it is no recording;
 * - a chat's key: it goes along with a question, so that the service can save the reply;
 * - the secret of a link, in one place: sealed with the chat's key, and nothing with it, for the user's other devices.
 */
export function problems(notes: readonly Note[], sent: readonly string[]): string[] {
  const codes = dataOf(notes, "secret", (use) => use.startsWith("phala-chat recovery v1|")).map(codeOf);
  const requests = requestsOf(notes);
  const access = dataOf(notes, "access");
  const links = dataOf(notes, "secret", (use) => use.startsWith("phala-chat share "));
  return [
    ...access.length && access.every((secret) => findIn(requests, secret).length) ? [] : ["The recording lacks what was sent."],
    ...dataOf(notes, "secret").flatMap((secret) => findIn(links.includes(secret) ? sent.filter((text) => text !== secret) : sent, secret)).map((text) => `A key left: ${text}`),
    ...sent.filter((text) => codes.some((code) => text.toUpperCase().replaceAll("-", "").includes(code))).map((text) => `A recovery code left: ${beginning(text)}`),
  ];
}
