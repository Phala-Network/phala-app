// The documents beside a chat: what can be done with each, and the way back for a deleted one.
import { effect, signal, Text, untracked, View } from "nsh";
import { ActionMenu, type ActionSection, Button, Icon, icons, LIT, Muted, PressTarget, Sheet } from "../ui";
import { confirmed } from "../ui/alert";
import { notify } from "../ui/Notifications";
import { documentFile, documentTitle, type Entry } from "./beside";
import { copyDocument } from "./clipboard";
import { MORE } from "./ConversationMenu";
import type { DeletedDocument } from "./engine/records";
import { RevisionConflict } from "./engine/storage";
import type { StoredDocument } from "./engine/stored";
import { ChatError } from "./engine/types";
import { t } from "./i18n";
import { readMarkdown } from "./markdown-document";
import { part } from "./part";
import { savedText } from "./preview/DocumentEditor";
import { type SaveFile, savedName } from "./save-file";
import type { ChatStore } from "./store";
import { Trouble } from "./Trouble";

const wordFile = part(() => import("./documents/docx"));

/** The two kinds of file that it can be saved as. */
export function saveActions(saveFile: SaveFile, value: () => StoredDocument): ActionSection["actions"] {
  const save = async (word: boolean) => {
    const now = value();
    try {
      await saveFile(savedName(documentFile(now, word ? "docx" : "md")), word ? (await wordFile()).toDocx(readMarkdown(now.text)) : now.text);
    } catch {
      notify(t("export.failed"), "danger");
    }
  };
  return [{ label: t("document.asWord"), icon: icons.download, symbol: "doc.richtext", onSelect: () => void save(true) }, { label: t("document.asMarkdown"), icon: icons.download, symbol: "doc.plaintext", onSelect: () => void save(false) }];
}

async function restoreDocument(store: ChatStore, entry: DeletedDocument) {
  if (!store.beside.hasRoom()) return;
  try {
    await store.beside.service.restore(entry);
    notify(t("removed.backAlone", { title: documentTitle(entry.value) }));
  } catch (error) {
    notify(t(error instanceof ChatError && error.kind === "notFound" ? "removed.gone" : "removed.failed"), "danger");
  }
  await store.beside.refresh();
}

/** `again`: it had changed since the person saw it, so they are asked. */
async function deleteDocument(store: ChatStore, { record: seen, pen }: Entry, again = false): Promise<void> {
  const { beside, engine } = store;
  if (pen) await pen.save();
  const record = pen?.current() ?? seen;
  const title = documentTitle(record.value);
  const local = pen && pen.status() !== "saved";
  if (local && record.revision) return void notify(t("document.deleteFailed"), "danger");
  const final = local || !engine.keepsRemoved;
  if ((again || final) && !await confirmed({
    title: t("document.deleteTitle"), description: t(again ? "document.deleteChanged" : "document.deleteFinal", { title }), confirm: t("common.delete"), cancel: t("common.cancel"),
  })) return;
  try {
    if (local) await pen.discard();
    else await beside.service.erase(record);
  } catch (error) {
    if (!(error instanceof RevisionConflict)) return void notify(t("document.deleteFailed"), "danger");
    await beside.refresh();
    const now = beside.entries().find((entry) => entry.record.value.id === record.value.id);
    // Without one, somebody else has deleted it.
    return now && deleteDocument(store, now, true);
  }
  beside.forget(record.value.id);
  await beside.refresh();
  notify(t("document.deleted", { title }), "success", final ? undefined : {
    label: t("common.undo"), onPress: () => void restoreDocument(store, { chat: record.chat, shell: record.revision + 1, value: record.value }),
  });
}

export function DocumentsSheet(props: { store: ChatStore; onClose: () => void }) {
  const { store } = props;
  const { beside, engine } = store;
  const { id } = store.selected();
  const gone = signal<readonly DeletedDocument[] | "failed">([]);
  const readGone = () => engine.keepsRemoved ? beside.service.deleted(id).then(gone.set, () => gone.set("failed")) : undefined;
  // One that is back can be deleted again, and is another entry then.
  effect(() => {
    const live = new Set(beside.entries().map(({ record }) => record.value.id));
    untracked(() => {
      const before = gone();
      if (before !== "failed") gone.set(before.filter(({ value }) => !live.has(value.id)));
      void readGone();
    });
  });
  const open = (entry: Entry) => { beside.open(entry); props.onClose(); };
  const actions = (entry: Entry): readonly ActionSection[] => [
    { actions: [{ label: t("document.copy"), icon: icons.copy, symbol: "doc.on.doc", onSelect: () => copyDocument(entry.record.value.text) }, ...saveActions(store.saveFile!, () => entry.record.value).slice(0, store.saveFile ? 2 : 0)] },
    { actions: [{ label: t("common.delete"), icon: icons.trash, symbol: "trash", destructive: true, onSelect: () => void deleteDocument(store, entry) }] },
  ];
  const ROW = "min-h-(--height-row) flex-row items-center gap-1 border-b border-border py-1.5 last:border-b-0";
  return (
    <Sheet open title={t("document.list")} onClose={props.onClose} footer={null}>
      <View class="gap-5">
        <View class="gap-3">
          <Muted text={t(beside.entries().length ? "document.about" : "document.none")} />
          <View role="group" accessibilityLabel={t("document.list")}>
            <Each of={beside.entries()} key={({ record }) => record.value.id}>
              {(entry) => {
                const title = () => documentTitle(entry().record.value);
                return (
                  <View class={ROW}>
                    <PressTarget accessibilityLabel={t("preview.open", { title: title() })} onPress={() => open(entry())} class={`-ml-2 min-h-9 pointer-coarse:min-h-(--touch) min-w-0 flex-1 justify-center gap-0.5 rounded-(--radius-item) px-2 py-1 ${LIT}`}>
                      <Text class="truncate text-sm text-foreground">{title()}</Text>
                      <Muted text={entry().pen?.deleted() ? t("document.deletedElsewhere") : savedText(entry().pen)} />
                    </PressTarget>
                    <If when={entry().pen?.deleted()} else={
                      <ActionMenu align="end" label={t("list.options", { title: title() })} sections={actions(entry())} class={MORE}><Icon source={icons.ellipsis} /></ActionMenu>
                    }>
                      <Button size="sm" label={t("document.keep")} onPress={() => void entry().pen!.keep()} />
                      <Button size="sm" variant="danger" label={t("common.delete")} onPress={() => void beside.discard(entry().pen!)} />
                    </If>
                  </View>
                );
              }}
            </Each>
          </View>
        </View>
        <If when={gone() === "failed"}><Trouble text={t("removed.unread")} onAgain={() => void readGone()} /></If>
        <If when={gone().length && gone() !== "failed"}>
          <View class="gap-3">
            <Text role="header" class="text-sm font-medium text-foreground">{t("removed.title")}</Text>
            <Muted text={t("document.goneAbout")} />
            <View role="group" accessibilityLabel={t("removed.title")}>
              <Each of={gone() as readonly DeletedDocument[]} key={({ value }) => value.id}>
                {(entry) => (
                  <View class={ROW}>
                    <Text class="min-w-0 flex-1 truncate text-sm text-foreground">{documentTitle(entry().value)}</Text>
                    <Button size="sm" label={t("bin.restore")} accessibilityLabel={t("bin.restoreChat", { title: documentTitle(entry().value) })} onPress={() => void restoreDocument(store, entry())} />
                  </View>
                )}
              </Each>
            </View>
          </View>
        </If>
      </View>
    </Sheet>
  );
}
