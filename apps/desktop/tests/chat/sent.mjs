// Everything that a device sends, as it leaves and as the service can read it, to
// look for keys in it.

/** Runs in the page, before its own code. Tells `sentNote` of secrets and of what is sealed. */
function listen() {
  const { subtle } = crypto;
  const bytesOf = (data) => ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
  const note = (kind, data, name = "") => {
    let text = "";
    for (const byte of bytesOf(data)) text += String.fromCharCode(byte);
    void window.sentNote(kind, btoa(text), name);
  };
  const numbers = new WeakMap();
  let made = 0;
  const secrets = new WeakMap();
  const derived = new WeakSet();
  const hook = (name, after) => {
    const real = subtle[name];
    SubtleCrypto.prototype[name] = async function (...args) {
      const result = await real.apply(this, args);
      after(result, ...args);
      return result;
    };
  };
  hook("importKey", (key, _format, data, algorithm) => {
    const name = algorithm.name ?? algorithm;
    if (name === "HKDF") secrets.set(key, bytesOf(data).slice());
    // Only the sealed channel is given the bytes of such a key. The app derives its own.
    if (name === "AES-GCM") numbers.set(key, `${performance.timeOrigin}-${made++}`);
  });
  const used = ({ info }, key) => { if (secrets.has(key)) note("secret", secrets.get(key), new TextDecoder().decode(info)); };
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
  // Records and files are sealed in WebAssembly, with a chat's key.
  for (const name of ["instantiate", "instantiateStreaming"]) {
    const real = WebAssembly[name];
    WebAssembly[name] = async (...args) => {
      const result = await real(...args);
      const exports = result.instance?.exports;
      if (!exports?.sealRecord) return result;
      const seals = Object.fromEntries(["sealRecord", "sealBlob"].map((name) => [name, (...given) => {
        const read = (at, length) => new Uint8Array(exports.memory.buffer, given.at(at), given.at(length));
        note("chatKey", read(1, 2));
        note("content", read(-2, -1));
        return exports[name](...given);
      }]));
      return { module: result.module, instance: { exports: { ...exports, ...seals } } };
    };
  }
}

/** Records a device from here on. */
export async function record(context) {
  const requests = [];
  const notes = [];
  context.on("request", (request) => requests.push(request));
  await context.exposeFunction("sentNote", (kind, data, name) => void notes.push({ kind, name, data: Buffer.from(data, "base64") }));
  await context.addInitScript(listen);
  const of = (kind) => notes.filter((each) => each.kind === kind);
  return {
    /** What was given to the key derivation, by the use that was made of it. */
    secrets: (use) => of("secret").filter(({ name }) => use(name)).map(({ data }) => data),
    accessSecrets: () => of("access").map(({ data }) => data),
    chatKeys: () => of("chatKey").map(({ data }) => data),
    /** What the service opens, a request in one piece. */
    opened: () => Object.values(Object.groupBy(of("request"), ({ name }) => name)).map((pieces) => Buffer.concat(pieces.map(({ data }) => data))),
    async all() {
      const outer = await Promise.all(requests.map(async (request) =>
        Buffer.concat([Buffer.from(`${request.url()}\n${JSON.stringify(await request.allHeaders().catch(() => request.headers()))}\n`), request.postDataBuffer() ?? Buffer.alloc(0)])));
      return [...outer, ...this.opened(), ...of("content").map(({ data }) => data)];
    },
  };
}

/** How the bytes look in a text, wherever in a longer base64 they stand. */
const written = (secret) => [
  secret.toString("latin1"), secret.toString("hex"), secret.toString("hex").toUpperCase(), [...secret].join(","),
  // Of the first and the last letters some bits belong to what is beside them.
  ...[0, 1, 2].map((before) => Buffer.concat([Buffer.alloc(before), secret]).toString("base64").replace(/=+$/, "").slice(before && before + 1, (secret.length + before) % 3 ? -1 : undefined)),
];

/** How something that was sent begins, to be read in a failed test. */
const beginning = (sent) => sent.toString("latin1").replace(/[^ -~]+/g, " ").slice(0, 200);

/** The beginning of each of `sent` that holds the secret as bytes, hex, a list of numbers, base64 or base64url. */
export function findIn(sent, secret) {
  const forms = written(secret);
  return sent.filter((each) => {
    const text = each.toString("latin1");
    const plain = text.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
    return [text, plain, plain.replaceAll("-", "+").replaceAll("_", "/")].some((one) => forms.some((form) => one.includes(form)));
  }).map(beginning);
}

/** The same for a recovery code as people write it, with or without hyphens. */
export function findCode(sent, code) {
  const letters = (text) => text.toUpperCase().replaceAll("-", "");
  return sent.filter((each) => letters(each.toString("latin1")).includes(letters(code))).map(beginning);
}
