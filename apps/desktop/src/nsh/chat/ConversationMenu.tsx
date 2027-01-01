import { type ActionSection, ActionMenu, Icon, icons, isMobileApp, isPhone, LIT_QUIET } from "../ui";
import { archiveConversations, binConversations, exportConversation } from "./dialogs";
import { activePath } from "./engine/tree";
import type { Conversation } from "./engine/types";
import { t } from "./i18n";
import type { ChatStore } from "./store";

/** Whether the service makes links, and the chat has a finished message to share. */
export const canShare = (store: ChatStore, conversation: Conversation) => Boolean(store.links.offer()) && !conversation.temporary && !conversation.binnedUntil
  && (conversation.body === "absent" || activePath(conversation).some((message) => !message.erased && !(message.role === "assistant" && message.status === "streaming")));

interface Extra {
  /** For the chat that is open. */
  onFind?: () => void;
  /** Asks for the project to put it in. */
  onMove?: (conversation: Conversation) => void;
  onShare?: (conversation: Conversation) => void;
  /** Shows its documents. */
  onDocuments?: () => void;
  /** Starts choosing several chats, where there is a list. */
  onSelect?: () => void;
  /** Called before the chat leaves its place in the list. */
  onLeave?: () => void;
}

/** What can be done with one chat. */
export function conversationActions(store: ChatStore, conversation: Conversation, onRename: (conversation: Conversation) => void, { onFind, onMove, onShare, onDocuments, onSelect, onLeave }: Extra = {}): readonly ActionSection[] {
  const pinned = Boolean(conversation.pinned);
  const archived = Boolean(conversation.archived);
  return [
    // At the bottom of a phone, the menu is far from the chat it is about.
    { title: isPhone && !isMobileApp ? conversation.title : undefined, actions: [
      ...(onFind ? [{ label: t("find.title"), icon: icons.search, symbol: "magnifyingglass", onSelect: onFind }] : []),
      { label: t("common.rename"), icon: icons.pencil, symbol: "pencil", onSelect: () => onRename(conversation) },
      ...(archived ? [] : [{ label: pinned ? t("list.unpin") : t("list.pin"), icon: pinned ? icons.pinOff : icons.pin, symbol: pinned ? "pin.slash" : "pin", onSelect: () => { onLeave?.(); store.engine.pin(conversation.id, !pinned); } }]),
      ...(onMove && store.projects().length ? [{ label: t("project.move"), icon: icons.folder, symbol: "folder", onSelect: () => onMove(conversation) }] : []),
      ...(onShare && canShare(store, conversation) ? [{ label: t("share.action"), icon: icons.link, symbol: "link", onSelect: () => onShare(conversation) }] : []),
      ...(onDocuments ? [{ label: t("document.list"), icon: icons.fileText, symbol: "doc.text", onSelect: onDocuments }] : []),
      ...(onFind && store.saveFile ? [{ label: t("common.export"), icon: icons.download, symbol: "square.and.arrow.up", onSelect: () => void exportConversation(store, conversation) }] : []),
      ...(onSelect ? [{ label: t("select.start"), icon: icons.listChecks, symbol: "checklist", onSelect }] : []),
    ] },
    { actions: [
      archived ? { label: t("archive.back"), icon: icons.archiveRestore, symbol: "tray.and.arrow.up", onSelect: () => store.engine.archive(conversation.id, false) }
        : { label: t("archive.move"), icon: icons.archive, symbol: "archivebox", onSelect: () => { onLeave?.(); archiveConversations(store, [conversation]); } },
      { label: t("bin.move"), icon: icons.trash, symbol: "trash", destructive: true, onSelect: () => void binConversations(store, [conversation], onLeave) },
    ] },
  ];
}

/** The look of a "…" button in a list. */
export const MORE = `size-(--height-more) pointer-coarse:size-(--touch) shrink-0 items-center justify-center rounded-(--radius-icon) ${LIT_QUIET} focus-visible:ring-2 focus-visible:ring-ring aria-expanded:bg-foreground/8`;

/** The same behind a "…" button. */
export function ConversationMenu(props: Extra & {
  store: ChatStore;
  conversation: Conversation;
  onRename: (conversation: Conversation) => void;
  /** More classes of the button. */
  class?: string;
}) {
  return (
    <ActionMenu align="end" label={t("list.options", { title: props.conversation.title })} sections={conversationActions(props.store, props.conversation, props.onRename, props)}
      class={`${MORE} ${props.class ?? ""}`}>
      <Icon source={icons.ellipsis} />
    </ActionMenu>
  );
}
