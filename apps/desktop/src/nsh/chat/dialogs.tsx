import { signal } from "nsh";
import { Button, Field, Sheet } from "../ui";
import { ask, canAsk, confirmed } from "../ui/alert";
import { notify } from "../ui/Notifications";
import { fileName, toJson, toMarkdown } from "./engine/history";
import type { Conversation } from "./engine/types";
import { t } from "./i18n";
import type { ChatStore } from "./store";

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
  if (await confirmed({ title: t("delete.oneTitle"), description: t("delete.one", { title }), confirm: t("bin.deleteNow"), cancel: t("common.cancel") })) store.remove(id);
}

export async function emptyBin(store: ChatStore) {
  if (await confirmed({ title: t("bin.emptyTitle"), description: t("bin.emptyAbout"), confirm: t("bin.empty"), cancel: t("common.cancel") })) store.emptyBin();
}

export async function binAll(store: ChatStore) {
  if (await confirmed({ title: t("delete.allTitle"), description: t("delete.all"), confirm: t("delete.allConfirm"), cancel: t("common.cancel") })) store.engine.binAll();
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

/** Asks for the new name in the system's alert. Where that has no field, `sheet` opens ours. */
export async function renameConversation(store: ChatStore, conversation: Conversation, sheet: () => void) {
  if (!canAsk) return sheet();
  const title = await ask({ title: t("rename.title"), label: t("rename.name"), value: conversation.title, confirm: t("common.rename"), cancel: t("common.cancel") });
  if (title?.trim()) store.engine.rename(conversation.id, title);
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
