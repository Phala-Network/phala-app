// The files that a reply made in a folder, as what can be opened beside the chat.
import { sizeOf } from "./FolderQuestion";
import type { Message } from "./engine/types";
import { t } from "./i18n";
import type { FileItem } from "./preview/file";
import type { ChatStore } from "./store";

/** Only what was made without an error. The card tells of the request; the file itself is read, and checked, once it is opened. */
export function createdFiles(store: ChatStore, message: Message): readonly FileItem[] {
  const writer = store.createdWith();
  if (!writer || message.role !== "assistant") return [];
  const chat = store.selected().id;
  // A reply that went on after it was cut short has the steps of several runs.
  const runs = [...new Set([message.run.id, ...message.responses.map(({ runId }) => runId)])];
  return message.parts.flatMap((part): FileItem | [] => {
    const card = part.type === "tool" && writer.card(chat, message.run.id, part);
    if (!card) return [];
    return {
      kind: "file", messageId: message.id, id: card.step, name: card.path.split("/").at(-1)!,
      about: [card.path.includes("/") && card.path, sizeOf(card)].filter(Boolean).join(" · "), failed: t("create.unopened"),
      async load() {
        for (const run of runs.slice(0, -1)) {
          const bytes = await writer.card(chat, run, part)!.open().catch(() => undefined);
          if (bytes) return bytes;
        }
        return writer.card(chat, runs.at(-1)!, part)!.open();
      },
    };
  });
}
