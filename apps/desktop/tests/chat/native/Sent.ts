// Records everything that the native app gives to Rust to be sent, before it is sealed there.
import type { ChatHostModule } from "./src/nsh/chat/service/platform-native";
import { dataOf, listen, type Note, problems, requestsOf } from "./leaks";

const notes: Note[] = [];
const outside: string[] = [];
const text = (bytes: Uint8Array) => Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");

/** The native module, with a look at what it gets. */
export function recorded<Host extends ChatHostModule>(host: Host): Host {
  globalThis.sentNote = (kind, data, name) => notes.push({ kind, name, data: atob(data) });
  listen();
  const { fetch } = globalThis;
  globalThis.fetch = (address, init) => {
    outside.push(`${address instanceof Request ? address.url : address} ${JSON.stringify([...new Headers(init?.headers)])} ${init?.body instanceof Uint8Array ? text(init.body) : init?.body ?? ""}`);
    return fetch(address, init);
  };
  const sealed = (key: Uint8Array, content: Uint8Array) => notes.push({ kind: "chatKey", name: "", data: text(key) }, { kind: "content", name: "", data: text(content) });
  const { ChatChannel, ChatRecords } = host;
  return {
    ...host,
    ChatChannel: class {
      constructor(...given: ConstructorParameters<typeof ChatChannel>) {
        const channel = new ChatChannel(...given);
        return {
          confirm: () => channel.confirm(),
          proof: () => channel.proof(),
          request(method: string, path: string, headers: Record<string, string>, body?: Uint8Array) {
            notes.push({ kind: "request", name: String(notes.length), data: `${method} ${path}\n${JSON.stringify(headers)}\n${body ? text(body) : ""}` });
            return channel.request(method, path, headers, body);
          },
        };
      }
    },
    ChatRecords: {
      openRecord: ChatRecords.openRecord,
      openBlob: ChatRecords.openBlob,
      sealRecord(key, vault, chat, record, revision, content) {
        sealed(key, content);
        return ChatRecords.sealRecord(key, vault, chat, record, revision, content);
      },
      sealBlob(key, vault, chat, blob, content) {
        sealed(key, content);
        return ChatRecords.sealBlob(key, vault, chat, blob, content);
      },
    },
  };
}

/** What is wrong with all that was sent until now. */
export const problemsSoFar = () => problems(notes, [...outside, ...requestsOf(notes), ...dataOf(notes, "content")]);
