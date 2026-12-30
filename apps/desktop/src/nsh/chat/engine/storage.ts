/** One encrypted entry at the service, and one entry here: a message, or what the list shows of a chat. */
export interface ChatRecord {
  chat: string;
  /** Unique within the chat. The record that describes the chat has the chat's own id. The settings have the account's id as both. */
  id: string;
  /** Counts up from 1 with each write. */
  revision: number;
  data: string;
}

/** Someone else wrote the record first: another tab, or another device. */
export class RevisionConflict extends Error {
  readonly current: ChatRecord;

  constructor(current: ChatRecord) {
    super("The record has a newer revision.");
    this.current = current;
  }
}

/**
 * Where one account's chats and settings are kept between sessions. The data is
 * what the user wrote, so an implementation that keeps it anywhere but in
 * memory must encrypt it on this device, bound to its chat, id and revision.
 */
export interface ChatStorage {
  /** The record that describes each chat, and the settings. */
  heads(): Promise<ChatRecord[]>;
  /** Every record of one chat. */
  records(chat: string): Promise<ChatRecord[]>;
  /** One record as it is now. */
  record(chat: string, id: string): Promise<ChatRecord | undefined>;
  /**
   * Writes the next revision. Throws `RevisionConflict` when the stored one is not
   * the one before it, and `ChatError` with `busy` for a reply the service still writes.
   */
  write(record: ChatRecord): Promise<void>;
  /** An image, kept apart from its message and never replaced. */
  readBlob(chat: string, id: string): Promise<string | undefined>;
  writeBlob(chat: string, id: string, data: string): Promise<void>;
  /** Deletes a chat with all its records and images. */
  remove(chat: string): Promise<void>;
}

/** The part of NSH's `Storage` used here. */
export interface KeyValues {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

/** Keeps the data as it is given: for memory, tests and sample chats only. */
export function plainStorage(values: KeyValues, prefix = ""): ChatStorage {
  const place = (chat: string, id: string) => `${prefix}${chat}/${id}`;
  const image = (chat: string, id: string) => place(chat, `image/${id}`);
  const read = async (chat: string, id: string): Promise<ChatRecord | undefined> => {
    const value = await values.getItem(place(chat, id));
    if (value === null) return undefined;
    const space = value.indexOf(" ");
    return { chat, id, revision: Number(value.slice(0, space)), data: value.slice(space + 1) };
  };
  /** Chat and record id of every record. */
  const list = async () => (await values.keys())
    .filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length).split("/"))
    .filter((names): names is [string, string] => names.length === 2);
  const readAll = async (names: [string, string][]) =>
    (await Promise.all(names.map(([chat, id]) => read(chat, id)))).filter((record) => record !== undefined);
  /** The check and the write are one step, so writes take turns. */
  let last = Promise.resolve();
  return {
    heads: async () => readAll((await list()).filter(([chat, id]) => chat === id)),
    records: async (chat) => readAll((await list()).filter(([owner]) => owner === chat)),
    record: read,
    write({ chat, id, revision, data }) {
      const written = last.then(async () => {
        const current = await read(chat, id);
        if (current && current.revision !== revision - 1) throw new RevisionConflict(current);
        await values.setItem(place(chat, id), `${revision} ${data}`);
      });
      last = written.catch(() => {});
      return written;
    },
    readBlob: async (chat, id) => await values.getItem(image(chat, id)) ?? undefined,
    writeBlob: (chat, id, data) => values.setItem(image(chat, id), data),
    async remove(chat) {
      for (const key of await values.keys()) if (key.startsWith(place(chat, ""))) await values.removeItem(key);
    },
  };
}

export function memoryValues(): KeyValues {
  const values = new Map<string, string>();
  return {
    getItem: async (key) => values.get(key) ?? null,
    setItem: async (key, value) => void values.set(key, value),
    removeItem: async (key) => void values.delete(key),
    keys: async () => [...values.keys()],
  };
}

/** Forgets everything when the app closes. */
export const memoryStorage = () => plainStorage(memoryValues());
