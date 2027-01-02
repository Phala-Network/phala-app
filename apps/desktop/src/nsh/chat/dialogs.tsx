import { announce, signal } from "nsh";
import { formatList, inLanguage } from "../../shared/lib/intl";
import { Button, Field, Sheet } from "../ui";
import { ask, canAsk, choose, confirmed } from "../ui/alert";
import { notify } from "../ui/Notifications";
import { savedChat } from "./address";
import { documentTitle } from "./package/documents-ui";
import { deleteDate, overdue } from "./engine/auto-delete";
import type { Asked } from "./engine/engine";
import { fileName, toJson, toMarkdown } from "./engine/history";
import { BIN } from "./engine/storage";
import { offered } from "./engine/trial";
import { attachmentsOf, filesGivenIn, withFollowing } from "./engine/tree";
import { ChatError, type Conversation, type Message } from "./engine/types";
import { countText, sentences, t } from "./i18n";
import { modelName } from "./models";
import { changedFiles, movedFiles } from "./reply-parts";
import { savedName } from "./save-file";
import type { ChatStore } from "./store";
import { wayBack } from "./way-back";

const dayFormat = inLanguage((language) => new Intl.DateTimeFormat(language, { month: "long", day: "numeric" }));
export const dayOf = (time: number) => dayFormat().format(time);

/** The day a chat in the bin is deleted. */
export const binDate = ({ binnedUntil }: Conversation) => dayOf(binnedUntil!);

export async function restore(store: ChatStore, id: string) {
  const result = await store.engine.restore(id);
  if (result === "gone") notify(t("bin.gone"), "danger");
  else if (result === "failed") notify(t("bin.failed"), "danger");
  return result === "restored";
}

/** The last offer to undo what was done with chats. */
let offer: { ids: readonly string[]; end: () => void } | undefined;
/** Takes the offer away for a chat that is back already. */
export const endOffer = (id: string) => { if (offer?.ids.includes(id)) offer.end(); };

/** Says what was done with one chat, or with how many, and offers to undo it. */
const said = (one: "bin.moved" | "archive.moved", many: "bin.movedMany" | "archive.movedMany", chats: readonly Conversation[], undo: () => void, more?: string) => {
  const end = notify(sentences(chats.length === 1 ? t(one, { title: chats[0]!.title }) : t(many, { count: chats.length }), more), "success", { label: t("common.undo"), onPress: undo });
  offer = { ids: chats.map(({ id }) => id), end };
};

/** Called before a chat is put away. Opens it again once it is back, if it was the open one and the user has begun nothing else since. LibreChat does the same. */
function returning(store: ChatStore, chats: readonly Conversation[]) {
  const [{ id } = { id: "" }, ...others] = chats;
  const wasOpen = !others.length && store.selected().id === id;
  return () => {
    const { text, attachments, reading } = store.unsent.draft();
    if (wasOpen && !savedChat(store) && !store.selected().temporary && !text && !attachments.length && !reading.length) store.engine.select(id);
  };
}

/** Whether chats are on their way into the bin, until that is asked and begun. Meanwhile no others go. */
export const binning = signal(false);

/** No question before it, as it can be undone, unless links end with it: they do not come back. */
export async function binConversations(store: ChatStore, chats: readonly Conversation[], onLeave?: () => void) {
  if (binning()) return;
  binning.set(true);
  const ids = chats.map(({ id }) => id);
  const open = returning(store, chats);
  try {
    // The list may take a moment.
    notify(t("bin.moving"), "neutral");
    const ends = await store.links.ending(ids);
    notify("");
    if (ends && !await confirmed({ title: t("share.binTitle"), description: ends, confirm: t("bin.move"), cancel: t("common.cancel") })) return;
  } finally {
    binning.set(false);
  }
  onLeave?.();
  const binned = await Promise.all(ids.map((id) => store.engine.bin(id)));
  // A chat that could not go there keeps its links.
  store.links.forget(new Set(ids.filter((_, at) => binned[at])));
  if (!binned.every(Boolean)) return void notify(t("bin.notMoved"), "danger");
  said("bin.moved", "bin.movedMany", chats, () => {
    void Promise.all(chats.map(({ id }) => restore(store, id))).then((back) => { if (back[0]) open(); });
  }, store.links.maybe());
}

export function archiveConversations(store: ChatStore, chats: readonly Conversation[]) {
  const open = returning(store, chats);
  for (const { id } of chats) store.engine.archive(id, true);
  said("archive.moved", "archive.movedMany", chats, () => {
    for (const { id, pinned } of chats) {
      store.engine.archive(id, false);
      if (pinned) store.engine.pin(id, true);
    }
    open();
  });
}

/** Said before chats, or only these messages of one, are deleted, if the computer may have files that were attached there. */
export const computerKeeps = (store: ChatStore, chats: readonly Conversation[], messages?: readonly Message[]) =>
  Boolean(store.features().workspace && store.computer()) && chats.some((chat) => chat.body
    || chat.messages.some(({ parts }) => parts.some(({ type }) => type === "tool")) && (messages ?? chat.messages).some((message) => attachmentsOf(message).length))
  && t("computer.keeps");

/** Said before chats are deleted for good, or the account leaves this device, where the app keeps copies of files that it changed. */
export const copiesGo = (store: ChatStore, chats: readonly Conversation[]) =>
  Boolean(store.rewind) && chats.some(({ body, messages }) => body ? store.folderEdits() : messages.some(changedFiles)) && t(store.folderMoves() || chats.some(({ messages }) => messages.some(movedFiles)) ? "move.copiesGo" : "edit.copiesGo");

/** Said before chats are deleted for good: their copies go, but not a former text that was not decided on. */
const deletesCopies = (store: ChatStore, chats: readonly Conversation[]) =>
  sentences(copiesGo(store, chats), store.rewind?.backups().some(({ chat }) => chats.some(({ id }) => id === chat)) && t("edit.formerStay"));

export async function deleteForGood(store: ChatStore, chat: Conversation, onLeave: () => void) {
  const { id, title } = chat;
  const asked = await store.engine.asked([id]);
  if (!await confirmed({ title: t("delete.oneTitle"), description: sentences(t("delete.one", { title }), computerKeeps(store, [chat]), deletesCopies(store, [chat])), note: wayBack("chat"), confirm: t("bin.deleteNow"), cancel: t("common.cancel") })) return;
  onLeave();
  store.engine.remove(id, asked);
}

/** Asks whether the messages after it go too, if there are any. Tells whether it was deleted. `again`: what was to go had changed since the question before. */
export async function deleteMessage(store: ChatStore, { id: messageId }: Message, again = false): Promise<boolean> {
  const open = store.selected().id;
  if (!store.selected().temporary) await store.links.fresh();
  const conversation = store.selected();
  const message = conversation.messages.find(({ id }) => id === messageId);
  if (conversation.id !== open || !message || message.erased) return false;
  // What comes from here on the user was not asked about.
  const asked = store.engine.askedMessage(messageId);
  const { id: chat, messages, temporary } = conversation;
  const leaving = withFollowing(messages, message.id).filter(({ erased }) => !erased);
  const { length: count } = leaving;
  const following = offered.deleteFollowing && count > 1;
  const only = messages.every(({ id, erased }) => erased || id === message.id);
  const stays = store.beside.entries().filter(({ record }) => leaving.some(({ id }) => id === record.value.from));
  const about = temporary ? t("erase.temporary") : sentences(again && t("erase.changed"), t("erase.about"), store.links.warning([chat]), computerKeeps(store, [conversation], leaving), stays.length > 0 && countText("document.stay", stays.length, { title: documentTitle(stays[0]!.record.value) }));
  const answer = await choose({
    title: t("erase.title"), description: sentences(about, only && !store.beside.entries().length ? t("erase.chat") : count > 1 && t("erase.mention")), note: temporary ? undefined : wayBack("message"), cancel: t("common.cancel"),
    answers: [
      { id: "one", label: following ? t("erase.one") : t("common.delete"), destructive: true },
      ...following ? [{ id: "following" as const, label: t("erase.following", { count }), destructive: true }] : [],
      ...stays.slice(0, 1).map(({ record }) => ({ id: "open" as const, label: t("preview.open", { title: documentTitle(record.value) }) })),
    ],
  });
  if (!answer) return false;
  if (answer === "open") {
    store.beside.open(stays[0]!);
    return false;
  }
  try {
    await store.engine.erase(asked, answer === "following");
    store.links.forget(new Set([chat]));
    announce(t("erase.done"));
    return true;
  } catch (error) {
    if (error instanceof ChatError && error.kind === "conflict") {
      return store.selected().id === chat && deleteMessage(store, message, true);
    }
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

/** Never says that it is done unless it is for every chat that the user was asked about. `question` is what the user was asked before it: the offer to try again can stay for hours, and there may be new chats by then. */
async function toAll(store: ChatStore, task: "binAll" | "removeAll" | "emptyBin", asked: Asked, question: (store: ChatStore) => Promise<void>) {
  const bins = task === "binAll";
  // The service is asked first, and may take a moment.
  const end = notify(t(bins ? "bin.moving" : "delete.deleting"), "neutral");
  const result = await store[task](asked);
  end();
  if (result === "done") return;
  // Trying again would change nothing.
  if (result === "unknown") return void notify(t("delete.allUnknown"), "neutral");
  const message = result === "unasked" ? t(bins ? "bin.allUnasked" : "delete.allUnasked") : t(bins ? "bin.allLeft" : "delete.allLeft");
  notify(message, "danger", { label: t("common.tryAgain"), onPress: () => void question(store) });
}

/** What the question is about, or why it cannot be put. */
async function askedOf(store: ChatStore, which: "all" | "bin", question: (store: ChatStore) => Promise<void>) {
  const asked = await store.asked(which);
  if (!asked) notify(t("delete.allUnasked"), "danger", { label: t("common.tryAgain"), onPress: () => void question(store) });
  return asked;
}

export async function emptyBin(store: ChatStore) {
  const asked = await askedOf(store, "bin", emptyBin);
  if (!asked) return;
  if (!await confirmed({ title: t("bin.emptyTitle"), description: sentences(t("bin.emptyAbout"), computerKeeps(store, store.bin()), deletesCopies(store, store.bin())), note: wayBack("chats"), confirm: t("bin.empty"), cancel: t("common.cancel") })) return;
  await toAll(store, "emptyBin", asked, emptyBin);
}

/** Asks which of the two: who deletes for privacy must not take the bin for the end of it. */
export async function binAll(store: ChatStore) {
  const asked = await askedOf(store, "all", binAll);
  if (!asked) return;
  const ends = await store.links.ending() ?? store.links.maybe();
  const answer = await choose({
    title: t("delete.allTitle"), description: sentences(t("delete.all", { date: dayOf(Date.now() + BIN) }), ends, computerKeeps(store, [...store.conversations(), ...store.bin()]), deletesCopies(store, [...store.conversations(), ...store.bin()])), note: wayBack("chats"), cancel: t("common.cancel"),
    answers: [
      ...offered.binAll ? [{ id: "bin" as const, label: t("bin.move") }] : [],
      ...offered.deleteAll ? [{ id: "now" as const, label: t("delete.allNow"), destructive: true }] : [],
    ],
  });
  if (answer) await toAll(store, answer === "bin" ? "binAll" : "removeAll", asked, binAll);
}

/** Asks first when that deletes chats soon. */
export async function setAutoDelete(store: ChatStore, days: number | undefined) {
  const now = Date.now();
  if (days) await store.links.fresh();
  const soon = days ? store.conversations().filter((chat) => overdue(chat, days, now)) : [];
  if (soon.length && !await confirmed({
    title: countText("auto.confirmTitle", soon.length), description: sentences(t("auto.confirmAbout", { days: days!, date: dayOf(deleteDate(soon[0]!, days, now)!) }), store.links.warning(soon.map(({ id }) => id)), computerKeeps(store, soon)), note: wayBack("chats"),
    confirm: t("auto.confirm"), cancel: t("common.cancel"),
  })) return;
  try {
    await store.engine.setAutoDelete(days);
  } catch {
    notify(t("auto.failed"), "danger");
  }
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
  if (conversation.behind && !await choose({
    title: t("export.missingTitle"), description: t("export.partial", { chats: conversation.title }), cancel: t("common.cancel"), answers: [{ id: "export", label: t("export.anyway") }],
  })) return;
  await save(store, savedName(fileName(conversation.title, "md")), toMarkdown(conversation, { modelName: (model) => modelName(store.models(), model, conversation.names), you: t("export.you"), attached: (name) => t("export.attached", { name }) }));
}

/** How many names a question lists. */
const NAMED = 5;
const named = (names: readonly string[]) =>
  formatList(names.length > NAMED + 1 ? [...names.slice(0, NAMED), t("export.more", { count: names.length - NAMED })] : names);

/** Everything as one file, and in words what is not in it. Nothing when no chat could be read. */
export async function prepareExport(store: ChatStore): Promise<{ gaps: string[]; content: string; at: number } | undefined> {
  const { chats, partial, unread, waiting, unknown, heard } = await store.engine.readWhole();
  const { projects, missing } = await store.engine.wholeProjects();
  if (!chats.length) return undefined;
  const { chats: whole, unread: damaged, missed } = await store.beside.withDocuments(chats);
  const incomplete = new Set([...partial, ...damaged]);
  const { settingsUnreadable } = store.history();
  const given = chats.flatMap(({ messages }) => messages.flatMap(filesGivenIn));
  const gaps = [
    !heard && t("export.unheard"),
    incomplete.size && t("export.partial", { chats: named(chats.filter(({ id }) => incomplete.has(id)).map(({ title }) => title)) }),
    missed && t("export.documents"),
    unread.length && t("export.chatsMissing", { chats: named(unread.map(({ title }) => title)) }),
    waiting && countText("export.waiting", waiting),
    unknown && countText("list.unreadable", unknown),
    missing.length && t("export.filesMissing", { files: named(missing) }),
    given.length && t("export.givenMissing", { files: named(given.map(({ name }) => name)) }),
    settingsUnreadable && t("export.settingsMissing"),
  ].filter((gap) => typeof gap === "string");
  const at = Date.now();
  return { gaps, at, content: toJson(whole, projects, settingsUnreadable ? { instructions: "" } : store.settings(), at, incomplete) };
}

/** A backup that silently misses a chat is worse than none: what is not in it is named first. */
export async function exportAll(store: ChatStore) {
  const whole = await prepareExport(store);
  if (!whole) return notify(t("export.noneRead"), "danger");
  const { gaps, content, at } = whole;
  if (gaps.length && !await choose({
    title: t("export.missingTitle"), description: gaps.join("\n\n"), cancel: t("common.cancel"), answers: [{ id: "export", label: t("export.anyway") }],
  })) return;
  await save(store, `chats-${new Date(at).toISOString().slice(0, 10)}.json`, content);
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
