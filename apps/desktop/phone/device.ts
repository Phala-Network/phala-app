// What the phone keeps of a chat that the service does not get, such as drafts:
// `ChatHost.openDevice` in src/nsh/chat/store.ts. Rust makes the key, keeps it in
// the phone's key storage and seals with it, so it never reaches TypeScript.
import { type ChatStorage, RevisionConflict } from "./src/nsh/chat/engine/storage";
import { phoneStorage } from "./src/phone/storage";

const noBin = () => Promise.reject(new Error("This storage has no bin."));

/** Rejects when the key is locked, lost or cannot be kept. Nothing is replaced then. */
export async function openDevice(account: string): Promise<ChatStorage> {
  const storage = phoneStorage(`device-${account}`, (current) => new RevisionConflict(current));
  await storage.heads();
  return { ...storage, bin: noBin, restore: noBin };
}
