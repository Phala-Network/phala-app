/**
 * Where one account's chats and settings are kept between sessions, as text by
 * key. The text is what the user wrote, so an implementation that keeps it
 * anywhere but in memory must encrypt it on this device, with a key that never
 * leaves it.
 */
export interface ChatStorage {
  entries(): Promise<[key: string, data: string][]>;
  set(key: string, data: string): Promise<void>;
  remove(key: string): Promise<void>;
}

/** Forgets everything when the app closes. */
export function memoryStorage(initial: Iterable<[string, string]> = []): ChatStorage {
  const data = new Map(initial);
  return {
    entries: async () => [...data],
    set: async (key, value) => { data.set(key, value); },
    remove: async (key) => { data.delete(key); },
  };
}
