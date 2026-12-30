import { Text, View } from "nsh";
import { Button, IconButton, icons, Muted, PressTarget, Sheet } from "../ui";
import { binDate, deleteForGood, emptyBin, restore } from "./dialogs";
import type { Conversation } from "./engine/types";
import { t } from "./i18n";
import type { ChatStore } from "./store";

/** The deleted chats, until the service deletes them for good. */
export function BinSheet(props: { store: ChatStore; onChosen: () => void; onClose: () => void }) {
  const { store } = props;
  const open = ({ id }: Conversation) => { props.onChosen(); store.engine.select(id); props.onClose(); };
  return (
    <Sheet open title={t("bin.title")} onClose={props.onClose} footer={
      <Button variant="danger" label={t("bin.empty")} disabled={!store.bin().length} onPress={() => void emptyBin(store)} />
    }>
      <View class="gap-3">
        <Muted text={t("bin.about")} />
        <If when={!store.bin().length}><Muted text={t("bin.none")} /></If>
        <View role="group" accessibilityLabel={t("bin.title")}>
          <Each of={store.bin()} key={({ id }) => id}>
            {(chat) => (
              <View class="min-h-(--height-row) flex-row items-center gap-1 border-b border-border py-1.5">
                <PressTarget accessibilityLabel={t("bin.read", { title: chat().title })} onPress={() => open(chat())} class="min-w-0 flex-1 gap-0.5 rounded-lg py-1">
                  <Text class="truncate text-sm text-foreground">{chat().title}</Text>
                  <Text class="text-xs leading-4 text-muted-foreground">{t("bin.until", { date: binDate(chat().binnedUntil!) })}</Text>
                </PressTarget>
                <Button size="sm" label={t("bin.restore")} accessibilityLabel={t("bin.restoreChat", { title: chat().title })} onPress={() => void restore(store, chat().id)} />
                <IconButton ghost label={t("bin.deleteChat", { title: chat().title })} icon={icons.trash} onPress={() => void deleteForGood(store, chat())} />
              </View>
            )}
          </Each>
        </View>
      </View>
    </Sheet>
  );
}
