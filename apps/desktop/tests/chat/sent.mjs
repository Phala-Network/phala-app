// Records everything that a page sends, as it leaves and as the service can read it.
import { listen, requestsOf } from "./leaks.ts";

/** Records and files are sealed in WebAssembly, with a chat's key. Runs in the page, after `listen`. */
function listenToSeals() {
  for (const name of ["instantiate", "instantiateStreaming"]) {
    const real = WebAssembly[name];
    WebAssembly[name] = async (...args) => {
      const result = await real(...args);
      const exports = result.instance?.exports;
      if (!exports?.sealRecord) return result;
      const seals = Object.fromEntries(["sealRecord", "sealBlob"].map((name) => [name, (...given) => {
        const note = (kind, at, length) => {
          let text = "";
          for (const byte of new Uint8Array(exports.memory.buffer, given.at(at), given.at(length))) text += String.fromCharCode(byte);
          void window.sentNote(kind, btoa(text), "");
        };
        note("chatKey", 1, 2);
        note("content", -2, -1);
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
  await context.exposeFunction("sentNote", (kind, data, name) => void notes.push({ kind, name, data: Buffer.from(data, "base64").toString("latin1") }));
  await context.addInitScript(listen);
  await context.addInitScript(listenToSeals);
  /** Each request as it leaves. */
  const outer = () => Promise.all(requests.map(async (request) =>
    `${request.url()}\n${JSON.stringify(await request.allHeaders().catch(() => request.headers()))}\n${request.postDataBuffer()?.toString("latin1") ?? ""}`));
  return {
    notes,
    outer,
    /** The same, as the service opens it, and what is sealed in them. */
    async all() {
      return [...await outer(), ...requestsOf(notes), ...notes.filter(({ kind }) => kind === "content").map(({ data }) => data)];
    },
  };
}
