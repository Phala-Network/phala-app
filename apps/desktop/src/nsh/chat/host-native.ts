// What the chat asks the desktop app for, beside the service itself. Only builds with Chat
// have the native side of it (`ext/pap-host/src/chat.rs`), so no other page may import this.
import type { AccountBalance, AccountFunding, ConfidentialProfileInput, ServiceProvider } from "../../shared/contracts";
import { resultOf } from "../native";

/** Where a key of the chat may still work, and the account's name where it is known. */
export interface ChatKeyLeft {
  provider: Exclude<ServiceProvider, "custom">;
  account?: string;
}

export interface ChatHostCalls {
  /** Saves a text or a file where the user chooses. False when they cancel */
  saveFile(name: string, content: string | Uint8Array<ArrayBuffer>): Promise<boolean>;
  /** The pages of a PDF as JSON, for `documents/pdf-native.ts` */
  readPdf(file: Uint8Array, room: number): Promise<string>;
  /** A picture with at most `side` pixels on its longer side, for `chat/attachments.ts` */
  shrinkPicture(file: Uint8Array, side: number): Promise<Uint8Array>;
  /** The chat's own keys, one for each way to pay, which stay on the native side */
  signIn: {
    /** Takes the key of an account login that was authorized into use, for the requests of this account alone.
        False when the login was cancelled first: then nothing has changed. */
    finish(login: { id: string; account: string; /** As the user knows it. */ name?: string; payer: string; profile: ConfidentialProfileInput; workspaceId?: number; funding?: AccountFunding }): Promise<boolean>;
    /** Cancels an account login, until its key is in use. A key that was made ends with `endKeys`. */
    cancel(id: string): Promise<void>;
    /** Those that have a key, and first the one that pays. */
    payers(): Promise<string[]>;
    usePayer(payer: string): Promise<void>;
    /** Not the one that pays. */
    removePayer(payer: string): Promise<void>;
    balance(payer: string): Promise<AccountBalance | null>;
    /** Ends the given-up keys that no reply can be using, and tells which could not be, the first time. */
    endKeys(): Promise<ChatKeyLeft[]>;
    /** Tells which keys may still work. */
    signOut(): Promise<ChatKeyLeft[]>;
  };
}

export async function chatHostCalls(): Promise<ChatHostCalls> {
  const { PapChat } = await import("pap-host");
  const invoke = async <T>(method: string, params: object = {}) => resultOf<T>(await PapChat.call(method, JSON.stringify(params)));
  return {
    saveFile: (name, content) => PapChat.saveFile(name, typeof content === "string" ? new TextEncoder().encode(content) : content),
    readPdf: (file, room) => PapChat.readPdf(file, room),
    shrinkPicture: (file, side) => PapChat.shrinkPicture(file, side),
    signIn: {
      finish: (login) => invoke("chat_sign_in", login),
      cancel: (id) => invoke("chat_cancel_sign_in", { id }),
      payers: () => invoke("chat_payers"),
      usePayer: (payer) => invoke("chat_use_payer", { payer }),
      removePayer: (payer) => invoke("chat_remove_payer", { payer }),
      balance: (payer) => invoke("chat_balance", { payer }),
      endKeys: () => invoke("chat_end_keys"),
      signOut: () => invoke("chat_sign_out"),
    },
  };
}
