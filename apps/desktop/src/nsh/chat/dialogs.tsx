import { signal } from "nsh";
import { AlertDialog } from "nsh/base";
import { Button, Field, Sheet } from "../ui";
import { notify } from "../ui/Notifications";
import { fileName, toJson, toMarkdown } from "./engine/history";
import type { Conversation } from "./engine/types";
import { t } from "./i18n";
import type { ChatStore } from "./store";

async function confirmed(title: string, description: string, confirmLabel: string): Promise<boolean> {
  const { action } = await AlertDialog.show({
    title, description,
    actions: [
      { label: t("common.cancel"), role: "cancel", id: "cancel" },
      { label: confirmLabel, role: "destructive", id: "confirm" },
    ],
  });
  return action === "confirm";
}

/** The day a chat in the bin is deleted for good. */
export const binDate = (until: number) => new Date(until).toLocaleDateString(t("language.tag"), { month: "long", day: "numeric" });

export async function restore(store: ChatStore, id: string) {
  const result = await store.engine.restore(id);
  if (result === "gone") notify(t("bin.gone"), "danger");
  else if (result === "failed") notify(t("bin.failed"), "danger");
  return result === "restored";
}

/** No question before it, as it can be undone. */
export function binConversation(store: ChatStore, { id, title }: Conversation) {
  store.engine.bin(id);
  notify(t("bin.moved", { title }), "success", { label: t("common.undo"), onPress: () => void restore(store, id).then((back) => { if (back) store.engine.select(id); }) });
}

export async function deleteForGood(store: ChatStore, { id, title }: Conversation) {
  if (await confirmed(t("delete.oneTitle"), t("delete.one", { title }), t("bin.deleteNow"))) store.remove(id);
}

export async function emptyBin(store: ChatStore) {
  if (await confirmed(t("bin.emptyTitle"), t("bin.emptyAbout"), t("bin.empty"))) store.emptyBin();
}

export async function binAll(store: ChatStore) {
  if (await confirmed(t("delete.allTitle"), t("delete.all"), t("delete.allConfirm"))) store.engine.binAll();
}

async function save(store: ChatStore, name: string, content: string) {
  try {
    await store.saveFile?.(name, content);
  } catch {
    notify(t("export.failed"), "danger");
  }
}

export async function exportConversation(store: ChatStore, { id }: Conversation) {
  await store.engine.readAll([id]);
  const conversation = store.conversations().find((current) => current.id === id);
  if (!conversation) return;
  if (conversation.body) return notify(t("export.unread"), "danger");
  const modelName = (id: string) => store.models().find((model) => model.id === id)?.name ?? id;
  await save(store, fileName(conversation.title, "md"), toMarkdown(conversation, { modelName, you: t("export.you"), attached: (name) => t("export.attached", { name }) }));
}

export async function exportAll(store: ChatStore) {
  await store.engine.readAll();
  // A backup that silently misses a chat is worse than none.
  if (store.conversations().some(({ body }) => body)) return notify(t("export.someUnread"), "danger");
  const now = Date.now();
  await save(store, `chats-${new Date(now).toISOString().slice(0, 10)}.json`, toJson(store.conversations(), now));
}

export function RenameSheet(props: { store: ChatStore; conversation: Conversation; onClose: () => void }) {
  const title = signal(props.conversation.title);
  const rename = () => {
    if (!title().trim()) return;
    props.store.engine.rename(props.conversation.id, title());
    props.onClose();
  };
  return (
    <Sheet open title={t("rename.title")} onClose={props.onClose} footer={<>
      <Button label={t("common.cancel")} onPress={props.onClose} />
      <Button variant="primary" label={t("common.rename")} disabled={!title().trim()} onPress={rename} />
    </>}>
      <Field autoFocus label={t("rename.name")} value={title()} onChange={title.set} onSubmit={rename} />
    </Sheet>
  );
}
