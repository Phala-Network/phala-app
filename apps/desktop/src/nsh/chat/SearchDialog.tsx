import { cleanup, computed, effect, signal, Text, untracked, View, windowSize } from "nsh";
import { Command } from "nsh/base";
import { Dialog, heightLeft, Icon, IconButton, icons, isLow } from "../ui";
import { searchConversations, type SearchResult } from "./engine/history";
import type { Message } from "./engine/types";
import { t } from "./i18n";
import type { ChatStore } from "./store";

const RECENT = 20;

/** A row is drawn once per id, so another match in the same chat needs another one. */
const rowId = ({ conversation, snippet }: SearchResult) => `${conversation.id} ${snippet ?? ""}`;

/** Finds a chat by its title or by what was said in it. */
export function SearchDialog(props: { store: ChatStore; onChosen: () => void; onClose: () => void }) {
  const query = signal("");
  /** Those of the chats not opened yet. Results fill in as they are read. */
  const texts = signal<ReadonlyMap<string, readonly Message[]>>(new Map());
  const closed = new AbortController();
  cleanup(() => closed.abort());
  const listed = computed(() => props.store.history().state === "ready");
  effect(() => {
    if (!listed()) return;
    // What cannot be read now is not found, as without a connection.
    untracked(() => props.store.engine.readTexts(closed.signal, (read) => texts.update((before) => new Map<string, readonly Message[]>([...before, ...read])))).catch(() => {});
  });
  const results = computed(() => {
    const conversations = props.store.conversations().map((chat) => chat.body ? { ...chat, messages: texts().get(chat.id) ?? [] } : chat);
    if (query().trim()) return searchConversations(conversations, query());
    return [...conversations].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, RECENT).map((conversation): SearchResult => ({ conversation }));
  });
  return (
    <Dialog open accessibilityLabel={t("list.search")} onOpenChange={({ open }) => { if (!open) props.onClose(); }}
      class={`mx-auto ${isLow() ? "mt-2" : "mt-12 md:mt-24"} w-[94%] max-w-xl overflow-hidden rounded-(--radius-dialog) border border-border bg-popover shadow-lg`}>
      <Command
        autoFocus
        filterable={false}
        query={query()}
        onQueryChange={({ query: next }) => query.set(next)}
        items={results().map((result) => ({
          id: rowId(result), label: [result.conversation.title, result.snippet].filter(Boolean).join(", "), group: query().trim() ? undefined : t("search.recent"),
        }))}
        placeholder={t("search.placeholder")}
        accessibilityLabel={t("list.chats")}
        searchAccessibilityLabel={t("list.search")}
        onCancel={props.onClose}
        onSelect={({ id }) => {
          const result = results().find((current) => rowId(current) === id);
          if (!result) return;
          props.store.engine.select(result.conversation.id);
          if (result.messageId) void props.store.engine.reveal(result.conversation.id, result.messageId);
          props.onChosen();
          props.onClose();
        }}
        searchPrefix={<Icon source={icons.search} muted />}
        searchSuffix={<IconButton ghost size="sm" label={t("common.close")} icon={icons.x} onPress={props.onClose} />}
        searchBarClass="flex-row items-center gap-2.5 border-b border-border pl-4 pr-2"
        searchClass="h-12 min-w-0 flex-1 text-sm pointer-coarse:text-base text-foreground placeholder:text-muted-foreground"
        listClass="p-2"
        // The field and the room around the dialog stay.
        listStyle={{ maxHeight: Math.min(384, isLow() ? heightLeft() - 72 : windowSize().height * 0.88 - 144) }}
        groupClass="px-3 py-1.5 text-xs font-medium text-muted-foreground"
        itemClass="min-h-10 pointer-coarse:min-h-(--touch) justify-center rounded-(--radius-item) px-3 py-2 hover:bg-popover-accent focus:bg-popover-accent active:bg-accent-active"
        renderItem={(entry) => {
          const result = results().find((current) => rowId(current) === entry.id);
          return (
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="truncate text-sm text-foreground">{result?.conversation.title}</Text>
              <If when={result?.snippet}>{(snippet) => <Text class="truncate text-xs text-muted-foreground">{snippet()}</Text>}</If>
            </View>
          );
        }}
        empty={<Text class="px-4 py-8 text-center text-sm text-muted-foreground">{t(props.store.history().state === "failed" ? "list.failed" : !listed() ? "list.loading" : query().trim() ? "search.none" : "list.empty")}</Text>}
      />
    </Dialog>
  );
}
