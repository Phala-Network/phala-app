// What the phone keeps of a chat that the service does not get, such as drafts:
// `ChatHost.openDevice` in src/nsh/chat/store.ts. Rust makes the key, keeps it in
// the phone's key storage and seals with it, so it never reaches TypeScript.
import { KeyLost } from "./src/nsh/chat/engine/sealed";
import { type ChatStorage, RevisionConflict } from "./src/nsh/chat/engine/storage";
import { phoneStorage } from "./src/phone/storage";

const never = () => Promise.reject(new Error("Drafts have no history."));

/** Rejects when the key is locked, lost or cannot be kept. Nothing is replaced then. */
export async function openDevice(account: string): Promise<ChatStorage> {
  const { clear, ...storage } = phoneStorage(`device-${account}`, (current) => new RevisionConflict(current));
  try {
    await storage.heads();
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "lost")) throw error;
    throw new KeyLost(async () => {
      await clear();
      return openDevice(account);
    });
  }
  return { ...storage, erase: never, bin: never, restore: never, setDeleteDates: never, readTo: never, removeBlob: never };
}
