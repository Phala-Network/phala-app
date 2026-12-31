import { Text, View, type JSX } from "nsh";
import { Button, createRows, IconButton, icons, LIT, Muted, PressTarget, Sheet } from "../ui";
import { labels } from "../ui/labels";
import { binDate, deleteForGood, emptyBin, endOffer, restore } from "./dialogs";
import type { Conversation } from "./engine/types";
import { t } from "./i18n";
import type { ChatStore } from "./store";

interface ShelfProps {
  store: ChatStore;
  onChosen: () => void;
  onClose: () => void;
}

/** The deleted chats, until the service deletes them for good. */
export function BinSheet(props: ShelfProps) {
  const { store } = props;
  return (
    <Shelf {...props} title={t("bin.title")} about={t("bin.about")} none={t("bin.none")} chats={store.bin()}
      detail={(chat) => t("bin.until", { date: binDate(chat) })} back={t("bin.restore")} backLabel={({ title }) => t("bin.restoreChat", { title })} onBack={({ id }) => void restore(store, id)}
      action={(chat, onLeave) => <IconButton ghost label={t("bin.deleteChat", { title: chat.title })} icon={icons.trash} onPress={() => void deleteForGood(store, chat, onLeave)} />}
      footer={<>
        <View class="mr-auto"><Button variant="danger" label={t("bin.empty")} disabled={!store.bin().length} onPress={() => void emptyBin(store)} /></View>
        <Button label={labels.done()} onPress={props.onClose} />
      </>} />
  );
}

/** The chats that are kept, but not in the list. */
export function ArchiveSheet(props: ShelfProps) {
  const { store } = props;
  return (
    <Shelf {...props} title={t("archive.title")} about={t("archive.about")} none={t("archive.none")} chats={store.archived()}
      back={t("archive.restore")} backLabel={({ title }) => t("archive.restoreChat", { title })} onBack={({ id }) => store.engine.archive(id, false)} />
  );
}

/** Chats that are not in the list, and the way back for each. */
function Shelf(props: ShelfProps & {
  title: string;
  about: string;
  none: string;
  chats: readonly Conversation[];
  detail?: (chat: Conversation) => string;
  back: string;
  backLabel: (chat: Conversation) => string;
  onBack: (chat: Conversation) => void;
  /** It calls `onLeave` before the chat goes. */
  action?: (chat: Conversation, onLeave: () => void) => JSX.Element;
  footer?: JSX.Element;
}) {
  const rows = createRows(() => props.chats.map(({ id }) => id));
  // Here is where they can be brought back, so the offer to undo has done its work.
  for (const { id } of props.chats) endOffer(id);
  const open = ({ id }: Conversation) => { props.onChosen(); props.store.engine.select(id); props.onClose(); };
  return (
    <Sheet open title={props.title} onClose={props.onClose} footer={props.footer}>
      <View class="gap-3">
        <Muted text={props.chats.length ? props.about : props.none} />
        <View role="group" accessibilityLabel={props.title}>
          <Each of={props.chats} key={({ id }) => id}>
            {(chat) => (
              <View class="min-h-(--height-row) flex-row items-center gap-1 border-b border-border py-1.5 last:border-b-0">
                <PressTarget ref={rows.ref(() => chat().id)} accessibilityLabel={t("bin.read", { title: chat().title })} onPress={() => open(chat())} class={`-ml-2 min-h-9 pointer-coarse:min-h-(--touch) min-w-0 flex-1 justify-center gap-0.5 rounded-(--radius-item) px-2 py-1 ${LIT}`}>
                  <Text class="truncate text-sm text-foreground">{chat().title}</Text>
                  <If when={props.detail}>{(detail) => <Text class="text-sm text-muted-foreground">{detail()(chat())}</Text>}</If>
                </PressTarget>
                <Button size="sm" label={props.back} accessibilityLabel={props.backLabel(chat())} onPress={() => { rows.hold(chat().id); endOffer(chat().id); props.onBack(chat()); }} />
                {props.action?.(chat(), () => rows.hold(chat().id))}
              </View>
            )}
          </Each>
        </View>
      </View>
    </Sheet>
  );
}
