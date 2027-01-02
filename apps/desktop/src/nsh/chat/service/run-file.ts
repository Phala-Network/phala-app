import type { ChatStorage } from "../engine/storage";
import { ChatError } from "../engine/types";
import type { Bytes } from "./bytes";
import type { RecordCipher } from "./channel";
import type { VaultService } from "./service";

export function runFileSender(vault: string, knownKey: (chat: string) => Promise<Bytes | undefined>, cipher: RecordCipher, send: VaultService["send"]): ChatStorage["sendRunFile"] {
  return async (run, chat, { id, data }, signal) => {
    const key = await knownKey(chat);
    if (!key) throw new ChatError("notFound", "The computer is gone.");
    const sealed = await cipher.sealBlob(key, { vault, chat, blob: id }, data);
    signal.throwIfAborted();
    await send({ method: "PUT", path: `/v1/runs/${run}/files/${id}`, body: sealed, signal });
  };
}
