// The files that a reply made or changed in a folder, as what can be opened beside the chat.
import { signal, Text, View } from "nsh";
import { sizeOf } from "./FolderQuestion";
import type { Writer } from "./engine/folder-create";
import type { Change } from "./engine/folder-edit";
import type { Message } from "./engine/types";
import { t } from "./i18n";
import { changeOf, FolderChange } from "./package/folder-edit-ui";
import type { FileItem } from "./preview/file";
import type { ChatStore } from "./store";

type Card = NonNullable<ReturnType<Writer["card"]>>;

/** What a reply changed in a file, over the file itself: with the lines around it while the copy from before is there. */
function Changes(props: { of: readonly Card[] }) {
  return (
    <View class="gap-2">
      <Text role="header" accessibilityLevel={3} class="text-sm font-medium text-foreground">{t("edit.changes")}</Text>
      {props.of.map(({ before = "", after = "", context }) => {
        const change = signal<Change | undefined>(undefined);
        void Promise.resolve(context?.()).catch(() => undefined).then((found) => change.set(found ?? changeOf?.(before, after)));
        return <If when={change()}>{(of) => <FolderChange of={of()} />}</If>;
      })}
    </View>
  );
}

/** Only what was done without an error, each file once, as its last step left it. The card tells of the request; the file itself is read, and checked, once it is opened. */
export function createdFiles(store: ChatStore, message: Message): readonly FileItem[] {
  const writer = store.createdWith();
  if (!writer || message.role !== "assistant") return [];
  const chat = store.selected().id;
  // A reply that went on after it was cut short has the steps of several runs.
  const runs = [...new Set([message.run.id, ...message.responses.map(({ runId }) => runId)])];
  const loads = <T,>(read: (run: string) => Promise<T>) => async () => {
    for (const run of runs.slice(0, -1)) {
      const found = await read(run).catch(() => undefined);
      if (found) return found;
    }
    return read(runs.at(-1)!);
  };
  const files = new Map<string, { item: FileItem; changes: Card[] }>();
  const nameOf = (path: string) => path.split("/").at(-1)!;
  const about = (path: string, what: string) => [path.includes("/") && path, what].filter(Boolean).join(" · ");
  for (const part of message.parts) {
    if (part.type !== "tool") continue;
    const card = writer.card(chat, message.run.id, part);
    if (!card) continue;
    const key = `${card.folder}/${card.path}`;
    const isChange = card.after !== undefined;
    const changes = [...files.get(key)?.changes ?? [], ...isChange ? [{ ...card, context: loads(async (run) => writer.card(chat, run, part)?.context?.()) }] : []];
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
