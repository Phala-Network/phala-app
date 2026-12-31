// The links to copies of chats: made, listed and ended over the sealed channel.
// What strangers read is in share/page.
import { newSecret, SECRET, sealCopy } from "../share/link";
import { type Bytes, fromHex, toHex } from "./bytes";
import type { RecordCipher } from "./channel";
import type { VaultService } from "./service";

/** A link that has not ended. */
export interface SharedLink {
  id: string;
  chat: string;
  /** Makes the link again. Absent where this device cannot open it. */
  secret?: Bytes;
  createdAt: number;
  expiresAt: number;
  /** The operator took the copy away: nobody can open it. */
  removed: boolean;
}

export interface Shares {
  /** The newest first. */
  list(): Promise<SharedLink[]>;
  /**
   * Seals the copy and makes a link to it. `readTo`: how far the chat was read for it.
   * `ChatError` with `conflict` when a message was deleted since.
   */
  create(chat: string, copy: Bytes, expiresAt: number, readTo: number): Promise<Bytes>;
  /** Nobody new can open it from here on. */
  end(id: string): Promise<void>;
  endAll(): Promise<void>;
}

interface WireShare {
  id: string;
  chat_id: string;
  sealed_link: string;
  created_at: string;
  expires_at: string;
  removed: boolean;
}

export function vaultShares({ service, vault, cipher, keyOf }: {
  service: VaultService;
  vault: string;
  cipher: RecordCipher;
  /** The key of a chat that this device knows. */
  keyOf: (chat: string) => Promise<Bytes | undefined>;
}): Shares {
  /** With the chat's key, so that the user's other devices show the link too. */
  const place = (chat: string, id: string) => ({ vault, chat, blob: id });
  const secretOf = async ({ id, chat_id: chat, sealed_link }: WireShare): Promise<Bytes | undefined> => {
    try {
      const key = await keyOf(chat);
      const secret = key && new Uint8Array(await cipher.openBlob(key, place(chat, id), fromHex(sealed_link)));
      return secret?.length === SECRET ? secret : undefined;
    } catch {
      // It can still be ended.
      return undefined;
    }
  };
  return {
    async list() {
      const { shares } = await service.ask<{ shares: WireShare[] }>({ method: "GET", path: "/v1/shares" });
      return Promise.all(shares.map(async (share): Promise<SharedLink> => ({
        id: share.id, chat: share.chat_id, secret: await secretOf(share), removed: share.removed,
        createdAt: Date.parse(share.created_at), expiresAt: Date.parse(share.expires_at),
      })));
    },
    async create(chat, copy, expiresAt, readTo) {
      const key = await keyOf(chat);
      if (!key) throw new Error("The chat has no key.");
      const secret = newSecret();
      const { id, sealed } = await sealCopy(secret, copy);
      const query = new URLSearchParams({ chat, sealed_link: toHex(await cipher.sealBlob(key, place(chat, id), secret)), expires_at: new Date(expiresAt).toISOString(), read_to: String(readTo) });
      await service.send({ method: "PUT", path: `/v1/shares/${id}?${query}`, body: sealed });
      return secret;
    },
    end: (id) => service.send({ method: "DELETE", path: `/v1/shares/${id}` }),
    endAll: () => service.send({ method: "DELETE", path: "/v1/shares" }),
  };
}
