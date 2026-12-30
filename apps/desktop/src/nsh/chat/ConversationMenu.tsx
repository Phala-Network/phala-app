import { type ActionSection, ActionMenu, Icon, icons } from "../ui";
import { binConversation, exportConversation } from "./dialogs";
import type { Conversation } from "./engine/types";
import { t } from "./i18n";
import type { ChatStore } from "./store";

/** What can be done with one chat. */
export function conversationActions(store: ChatStore, conversation: Conversation, onRename: (conversation: Conversation) => void, onFind?: () => void): readonly ActionSection[] {
  const pinned = Boolean(conversation.pinned);
  return [
    { actions: [
      ...(onFind ? [{ label: t("find.title"), icon: icons.search, symbol: "magnifyingglass", onSelect: onFind }] : []),
      { label: t("common.rename"), icon: icons.pencil, symbol: "pencil", onSelect: () => onRename(conversation) },
      { label: pinned ? t("list.unpin") : t("list.pin"), icon: pinned ? icons.pinOff : icons.pin, symbol: pinned ? "pin.slash" : "pin", onSelect: () => store.engine.pin(conversation.id, !pinned) },
      ...(store.saveFile ? [{ label: t("common.export"), icon: icons.download, symbol: "square.and.arrow.up", onSelect: () => void exportConversation(store, conversation) }] : []),
    ] },
    { actions: [{ label: t("bin.move"), icon: icons.trash, symbol: "trash", destructive: true, onSelect: () => binConversation(store, conversation) }] },
  ];
}

/** The same behind a "…" button. */
export function ConversationMenu(props: {
  store: ChatStore;
  conversation: Conversation;
  onRename: (conversation: Conversation) => void;
  /** For the chat that is open. */
  onFind?: () => void;
  /** More classes of the button. */
  class?: string;
}) {
  return (
    <ActionMenu align="end" label={t("list.options", { title: props.conversation.title })} sections={conversationActions(props.store, props.conversation, props.onRename, props.onFind)}
      class={`size-8 pointer-coarse:size-(--touch) shrink-0 items-center justify-center rounded-full hover:bg-border focus-visible:ring-2 focus-visible:ring-ring aria-expanded:bg-border ${props.class ?? ""}`}>
      <Icon source={icons.ellipsis} />
    </ActionMenu>
  );
}
