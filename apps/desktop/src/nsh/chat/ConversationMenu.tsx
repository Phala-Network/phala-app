import { View } from "nsh";
import { Icon, icons, Menu, MenuItem, MenuSeparator } from "../ui";
import { deleteConversation, exportConversation } from "./dialogs";
import type { Conversation } from "./engine/types";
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
      <View role="button" focusable accessibilityLabel={`Options for ${props.conversation.title}`}
        class={`size-8 pointer-coarse:size-11 shrink-0 items-center justify-center rounded-full hover:bg-border focus-visible:ring-2 focus-visible:ring-ring aria-expanded:bg-border ${props.class ?? ""}`}>
        <Icon source={icons.ellipsis} />
      </View>
    }>
      <MenuItem label="Rename" icon={icons.pencil} onSelect={() => props.onRename(props.conversation)} />
      <MenuItem label={pinned() ? "Unpin" : "Pin"} icon={pinned() ? icons.pinOff : icons.pin} onSelect={() => store.engine.pin(props.conversation.id, !pinned())} />
      <If when={store.saveFile}>
        <MenuItem label="Export" icon={icons.download} onSelect={() => void exportConversation(store, props.conversation)} />
      </If>
      <MenuSeparator />
      <MenuItem destructive label="Delete" icon={icons.trash} onSelect={() => void deleteConversation(store, props.conversation)} />
    </Menu>
  );
}
