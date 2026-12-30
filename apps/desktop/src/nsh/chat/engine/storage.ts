import type { Conversation } from "./types";

/**
 * Where conversations are kept between sessions. There is no implementation
 * yet: conversations live in memory only. One must encrypt on the device, with a
 * key that never leaves it, before anything is written or synced.
 */
export interface ConversationStorage {
  load(): Promise<Conversation[]>;
  save(conversation: Conversation): Promise<void>;
  remove(id: string): Promise<void>;
}
