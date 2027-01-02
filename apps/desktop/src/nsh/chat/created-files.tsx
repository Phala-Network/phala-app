// The files that a reply made or changed in a folder, as what can be opened beside the chat.
import { Text, View } from "nsh";
import { sizeOf } from "./FolderQuestion";
import type { Document } from "./engine/folder-create";
import type { Message, ToolPart } from "./engine/types";
import { t } from "./i18n";
import { changeOf, FolderChange } from "./package/folder-edit-ui";
import type { FileItem } from "./preview/file";
import type { ChatStore } from "./store";

/** What a reply changed in a file, over the file itself. */
function Changes(props: { of: readonly Document[] }) {
  return (
    <View class="gap-2">
      <Text role="header" accessibilityLevel={3} class="text-sm font-medium text-foreground">{t("edit.changes")}</Text>
      {props.of.map(({ before = "", after = "" }) => changeOf && <FolderChange of={changeOf(before, after)} />)}
    </View>
  );
}

/** Only what was done without an error, each file once, as its last step left it. The card tells of the request; the file itself is read, and checked, once it is opened. After a change that could not be verified there is the copy from before it. */
export function createdFiles(store: ChatStore, message: Message): readonly FileItem[] {
  const writer = store.createdWith();
  if (!writer || message.role !== "assistant") return [];
  const chat = store.selected().id;
  // A reply that went on after it was cut short has the steps of several runs.
  const runs = [...new Set([message.run.id, ...message.responses.map(({ runId }) => runId)])];
  const loads = (read: (run: string) => Promise<Uint8Array>) => async () => {
    for (const run of runs.slice(0, -1)) {
      const bytes = await read(run).catch(() => undefined);
      if (bytes) return bytes;
    }
    return read(runs.at(-1)!);
  };
  const files = new Map<string, { item: FileItem; changes: Document[] }>();
  const nameOf = (path: string) => path.split("/").at(-1)!;
  const about = (path: string, what: string) => [path.includes("/") && path, what].filter(Boolean).join(" · ");
  for (const part of message.parts) {
    if (part.type !== "tool") continue;
    const card = writer.card(chat, message.run.id, part);
    if (!card) {
      const path = copied(part);
      if (writer.editor && path) files.set(part.callId, { changes: [], item: {
        kind: "file", messageId: message.id, id: part.callId, name: nameOf(path), about: about(path, t("edit.copy")), failed: t("edit.noCopy"),
        load: loads((run) => writer.editor!.copy(chat, run, part.callId)),
      } });
      continue;
    }
    const key = `${card.folder}/${card.path}`;
    const isChange = card.after !== undefined;
    const changes = [...files.get(key)?.changes ?? [], ...isChange ? [card] : []];
    // The last one stands last.
    files.delete(key);
    files.set(key, { changes, item: {
      kind: "file", messageId: message.id, id: card.step, name: nameOf(card.path), about: about(card.path, isChange ? t("edit.changed") : sizeOf(card)), failed: t("create.unopened"),
      above: changes.length ? () => <Changes of={changes} /> : undefined,
      load: loads((run) => writer.card(chat, run, part)!.open()),
    } });
  }
  return [...files.values()].map(({ item }) => item);
}

/** The path of a change that could not be verified. */
const copied = ({ name, error, output, input }: ToolPart) =>
  name === "folder_edit" && error && output?.text?.startsWith("Could not verify") && typeof input.path === "string" ? input.path : undefined;
