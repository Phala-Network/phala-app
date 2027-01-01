// The chat service from the desktop and phone apps. The verifier, the encryption
// and the sign-in are in Rust: ext/chat-host.
import type { ChannelProof } from "../engine/types";
import type { ManyValues } from "../engine/storage";
import { channelError, type RecordCipher, type ReleaseList, type Releases, type SealedChannel, type ServicePlatform, unreadableList } from "./channel";
import { type AcceptedReleases, fixedReleases, listedChannel, listedReleases, refuted } from "./releases";

interface NativeRequest {
  respond(): Promise<number>;
  read(): Promise<Uint8Array | null | undefined>;
  cancel(): void;
}

interface NativeChannel {
  confirm(): Promise<void>;
  proof(): string | null | undefined;
  request(method: string, path: string, headers: Record<string, string>, body?: Uint8Array): NativeRequest;
}

interface NativeCopy {
  get(key: string): Promise<string | null | undefined>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
  keys(): Promise<string[]>;
  /** JSON: the values in the order of the keys, `null` where there is none. */
  getAll(keys: string[]): Promise<string>;
  /** JSON: pairs of key and value. */
  entries(prefixes: string[]): Promise<string>;
  /** Pairs of key and value as JSON. `null` removes. */
  write(changes: string): Promise<void>;
}

/** The module `chat-host`. Web builds, which share this folder, do not have it. */
export interface ChatHostModule {
  ChatChannel: new (origin: string, account: string, releases: string[]) => NativeChannel;
  ChatCopy: new (vault: string) => NativeCopy;
  /** The copies of all vaults. */
  ChatCopies: { clear(): Promise<void> };
  ChatReceipts: { refute(receipt: string, report: string, nonce: string, releases: string[]): Promise<string | null | undefined> };
  ChatReleases: { read(url: string, root: string): Promise<string> };
  ChatRecords: {
    sealRecord(key: Uint8Array, vault: string, chat: string, record: string, revision: number, content: Uint8Array): Promise<Uint8Array>;
    openRecord(key: Uint8Array, vault: string, chat: string, record: string, revision: number, sealed: Uint8Array): Promise<Uint8Array>;
    sealBlob(key: Uint8Array, vault: string, chat: string, blob: string, content: Uint8Array): Promise<Uint8Array>;
    openBlob(key: Uint8Array, vault: string, chat: string, blob: string, sealed: Uint8Array): Promise<Uint8Array>;
  };
}

const explained = (error: unknown, proof?: string | null) => channelError(error as Error, proof ? JSON.parse(proof) : undefined);

function openChannel({ ChatChannel }: ChatHostModule, origin: string, account: string, releases: string[]): SealedChannel {
  let channel: NativeChannel | undefined;
  const opened = () => channel ??= new ChatChannel(origin, account, releases);
  return {
    async confirm(_signal, report) {
      const tell = (proof?: string | null) => { if (proof) report({ facts: [], ...JSON.parse(proof) } satisfies ChannelProof); };
      const before = channel?.proof();
      try {
        await opened().confirm();
      } catch (error) {
        // The channel still has the proof before, which passed, if this try did not get as far as a new one.
        const proof = channel?.proof();
        const made = proof === before ? undefined : proof;
        tell(made);
        throw explained(error, made);
      }
      tell(channel?.proof());
    },
    async send({ method, path, headers, body }, signal) {
      signal.throwIfAborted();
      let request: NativeRequest | undefined;
      const stop = () => request?.cancel();
      const settle = () => signal.removeEventListener("abort", stop);
      const failed = (error: unknown) => {
        settle();
        return signal.aborted ? signal.reason : explained(error, channel?.proof());
      };
      signal.addEventListener("abort", stop, { once: true });
      try {
        const sent = request = opened().request(method, path, { ...headers }, body);
        return {
          status: await sent.respond(),
          body: new ReadableStream<Uint8Array>({
            async pull(controller) {
              try {
                const piece = await sent.read();
                if (piece) return controller.enqueue(piece);
                settle();
                controller.close();
              } catch (error) {
                controller.error(failed(error));
              }
            },
            cancel() {
              settle();
              sent.cancel();
            },
          }),
        };
      } catch (error) {
        throw failed(error);
      }
    },
  };
}

const cipherOf = ({ ChatRecords }: ChatHostModule): RecordCipher => ({
  sealRecord: (key, { vault, chat, record, revision }, content) => ChatRecords.sealRecord(key, vault, chat, record, revision, content),
  openRecord: (key, { vault, chat, record, revision }, sealed) => ChatRecords.openRecord(key, vault, chat, record, revision, sealed),
  sealBlob: (key, { vault, chat, blob }, content) => ChatRecords.sealBlob(key, vault, chat, blob, content),
  openBlob: (key, { vault, chat, blob }, sealed) => ChatRecords.openBlob(key, vault, chat, blob, sealed),
});

export const nativeReleases = ({ ChatReleases }: ChatHostModule, releases: Releases | ReleaseList): AcceptedReleases =>
  "url" in releases ? listedReleases(async () => JSON.parse(await ChatReleases.read(releases.url, JSON.stringify(releases.root))
    .catch((error) => { throw unreadableList(error.message, error.code === "network"); }))) : fixedReleases(releases);

const texts = (releases: readonly object[]) => releases.map((release) => JSON.stringify(release));

export const nativePlatform = (host: ChatHostModule, accepted: AcceptedReleases): ServicePlatform => ({
  openChannel: (origin, account) => listedChannel(accepted, ({ service }) => openChannel(host, origin, account, texts(service))),
  cipher: cipherOf(host),
  refuteReceipt: (receipt, { nonce, report }) => refuted(accepted, async (gateway) =>
    await host.ChatReceipts.refute(JSON.stringify(receipt), JSON.stringify(report), nonce, texts(gateway)).catch((error) => { throw explained(error); }) ?? undefined),
});

/** The copy of a vault's chats, as files. */
export function nativeCopy({ ChatCopy }: ChatHostModule, vault: string): ManyValues {
  const copy = new ChatCopy(vault);
  return {
    getItem: async (key) => await copy.get(key) ?? null,
    setItem: (key, value) => copy.set(key, value),
    removeItem: (key) => copy.remove(key),
    keys: () => copy.keys(),
    getItems: async (keys) => JSON.parse(await copy.getAll([...keys])),
    keysOf: async (...prefixes) => (await copy.keys()).filter((key) => prefixes.some((prefix) => key.startsWith(prefix))),
    entriesOf: async (...prefixes) => JSON.parse(await copy.entries(prefixes)),
    write: (changes) => copy.write(JSON.stringify(changes)),
  };
}
