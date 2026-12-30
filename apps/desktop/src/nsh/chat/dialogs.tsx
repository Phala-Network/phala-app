import { announce, signal } from "nsh";
import { Button, Field, Sheet } from "../ui";
import { ask, canAsk, choice, confirmed } from "../ui/alert";
import { notify } from "../ui/Notifications";
import { fileName, toJson, toMarkdown } from "./engine/history";
import { BIN } from "./engine/storage";
import { withFollowing } from "./engine/tree";
import type { Conversation, Message } from "./engine/types";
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

/** Asks whether the messages after it go too, if there are any. Tells whether it was deleted. */
export async function deleteMessage(store: ChatStore, message: Message) {
  const { messages, temporary } = store.selected();
  const { length: count } = withFollowing(messages, message.id).filter(({ erased }) => !erased);
  const following = count > 1;
  const only = messages.every(({ id, erased }) => erased || id === message.id);
  const about = temporary ? t("erase.temporary") : t("erase.about");
  const action = await choice({
    title: t("erase.title"), cancel: t("common.cancel"), description: only ? `${about} ${t("erase.chat")}` : following ? `${about} ${t("erase.mention")}` : about,
    actions: [
      { label: following ? t("erase.one") : t("common.delete"), role: "destructive", id: "one" },
      ...(following ? [{ label: t("erase.following", { count }), role: "destructive" as const, id: "following" as const }] : []),
    ],
  });
  if (!action) return false;
  try {
    await store.engine.erase(message.id, action === "following");
    announce(t("erase.done"));
    return true;
  } catch {
    notify(t("erase.failed"), "danger");
    return false;
  }
}

export async function keepDraftsAgain(store: ChatStore) {
  if (!await confirmed({ title: t("drafts.again"), description: t("drafts.againAbout"), confirm: t("drafts.againConfirm"), cancel: t("common.cancel") })) return;
  try {
    await store.unsent.keepAgain();
    notify(t("drafts.kept"));
  } catch {
    notify(t("drafts.unkept"), "danger");
  }
}

export async function emptyBin(store: ChatStore) {
  if (await confirmed({ title: t("bin.emptyTitle"), description: t("bin.emptyAbout"), confirm: t("bin.empty"), cancel: t("common.cancel") })) store.emptyBin();
}

/** Asks which of the two: who deletes for privacy must not take the bin for the end of it. */
export async function binAll(store: ChatStore) {
  const action = await choice({
    title: t("delete.allTitle"), cancel: t("common.cancel"), description: t("delete.all", { date: binDate(Date.now() + BIN) }),
    actions: [
      { label: t("delete.allConfirm"), id: "bin" },
      { label: t("delete.allNow"), role: "destructive", id: "now" },
    ],
  });
  if (action === "bin") store.engine.binAll();
  else if (action === "now") store.removeAll();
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
