import { View } from "nsh";
import { Icon, icons, Menu, MenuItem, MenuSeparator } from "../ui";
import { deleteConversation, exportConversation } from "./dialogs";
import type { Conversation } from "./engine/types";
import { t } from "./i18n";
import type { ChatStore } from "./store";

/** What can be done with one chat, behind a "…" button. */
export function ConversationMenu(props: {
  store: ChatStore;
  conversation: Conversation;
  onRename: (conversation: Conversation) => void;
  /** More classes of the button. */
  class?: string;
}) {
  const { store } = props;
  const pinned = () => Boolean(props.conversation.pinned);
  return (
    <Menu align="end" trigger={
      <View role="button" focusable accessibilityLabel={t("list.options", { title: props.conversation.title })}
        class={`size-8 pointer-coarse:size-11 shrink-0 items-center justify-center rounded-full hover:bg-border focus-visible:ring-2 focus-visible:ring-ring aria-expanded:bg-border ${props.class ?? ""}`}>
        <Icon source={icons.ellipsis} />
      </View>
    }>
      <MenuItem label={t("common.rename")} icon={icons.pencil} onSelect={() => props.onRename(props.conversation)} />
      <MenuItem label={pinned() ? t("list.unpin") : t("list.pin")} icon={pinned() ? icons.pinOff : icons.pin} onSelect={() => store.engine.pin(props.conversation.id, !pinned())} />
      <If when={store.saveFile}>
        <MenuItem label={t("common.export")} icon={icons.download} onSelect={() => void exportConversation(store, props.conversation)} />
      </If>
      <MenuSeparator />
      <MenuItem destructive label={t("common.delete")} icon={icons.trash} onSelect={() => void deleteConversation(store, props.conversation)} />
    </Menu>
  );
}
