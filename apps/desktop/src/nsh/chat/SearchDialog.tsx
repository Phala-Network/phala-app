import { announce, batch, cleanup, computed, effect, fontScale, signal, Text, untracked, View, windowSize } from "nsh";
import { Command, type CommandRef } from "nsh/base";
import { Dialog, heightLeft, Icon, IconButton, icons, isLow } from "../ui";
import { searchConversations, type SearchResult } from "./engine/history";
import type { Message } from "./engine/types";
import type { Sought } from "./find";
import { t } from "./i18n";
import type { ChatStore } from "./store";

const RECENT = 20;

/** A row is drawn once per id, so another match in the same chat needs another one. */
const rowId = ({ conversation, snippet }: SearchResult) => `${conversation.id} ${snippet ?? ""}`;

/** Finds a chat by its title or by what was said in it. */
export function SearchDialog(props: { store: ChatStore; onChosen: () => void; /** The message that matched, in the chat that was chosen. */ onFound: (sought: Sought) => void; onClose: () => void }) {
  const query = signal("");
  /** Those of the chats not opened yet. Results fill in as they are read. */
  const texts = signal<ReadonlyMap<string, readonly Message[]>>(new Map());
  /** How many chats are still to be read. */
  const left = signal(0);
  const failed = signal(false);
  const closed = new AbortController();
  cleanup(() => closed.abort());
  const listed = computed(() => props.store.history().state === "ready");
  effect(() => {
    if (!listed()) return;
    untracked(() => {
      failed.set(false);
      props.store.engine.readTexts(closed.signal, (read, remaining) => batch(() => {
        texts.update((before) => new Map<string, readonly Message[]>([...before, ...read]));
        left.set(remaining);
      })).then((missing) => batch(() => { left.set(missing); failed.set(missing > 0); }), () => failed.set(true));
    });
  });
  const conversations = computed(() => props.store.conversations().map((chat) => chat.body ? { ...chat, messages: texts().get(chat.id) ?? [] } : chat));
  const results = computed(() => {
    if (query().trim()) return searchConversations(conversations(), query());
    return [...conversations()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, RECENT).map((conversation): SearchResult => ({ conversation }));
  });
  /** Why there may be more than what shows. */
  const unfinished = computed(() => {
    const { state, unheard } = props.store.history();
    if (state !== "ready") return t(state === "loading" ? "list.loading" : "list.failed");
    if (!query().trim()) return undefined;
    if (!left()) return unheard ? t("search.unheard") : undefined;
    const all = conversations().length;
    return t(failed() ? "search.part" : "search.reading", { count: all - left(), all });
  });
  /** The same, below the chats found so far. */
  const footer = computed(() => results().length ? unfinished() : undefined);
  effect(() => {
    if (!unfinished()) untracked(() => { if (query().trim() && !results().length) announce(t("search.none")); });
  });

  let command: CommandRef | undefined;
  let highlighted: string | undefined;
  /** The highlight was on the first row when it last moved. */
  let onFirst = false;
  /** The chats whose rows are drawn, in and near the view, by row: a chat's new row may come before its old one goes. */
  const drawn = new Map<string, string>();
  /** The words the highlight was last set for. */
  let asked = "";
  /** Changes with the rows, and not with every word of a reply being written. */
  const found = computed(() => results().map(rowId).join("\n"));
  // `Command` shows new items only after a key or once a row is highlighted. That brings the row into view, so it is one that is there.
  effect(() => {
    found();
    query();
    requestAnimationFrame(() => untracked(() => {
      // Other words start at the first chat found, whichever rows are drawn by now.
      if (query() !== asked) {
        asked = query();
        onFirst = true;
        const [first] = results();
        if (first) command?.highlight(rowId(first));
        return;
      }
      const chats = new Set(drawn.values());
      const there = results().filter(({ conversation }) => chats.has(conversation.id));
      const same = there.find(({ conversation }) => conversation.id === highlighted);
      // Whoever has not left the first row is still on it when another chat gets there.
      const row = (same && onFirst ? results()[0] : same) ?? there[Math.floor(there.length / 2)] ?? results()[0];
      if (row) command?.highlight(rowId(row));
    }));
  });
  return (
    <Dialog open accessibilityLabel={t("list.search")} onOpenChange={({ open }) => { if (!open) props.onClose(); }}
      class={`mx-auto ${isLow() ? "mt-2" : "mt-12 md:mt-24"} w-[94%] max-w-xl overflow-hidden rounded-(--radius-dialog) border border-border bg-popover shadow-lg`}>
      <Command
        ref={(ref) => { command = ref; }}
        autoFocus
        filterable={false}
        query={query()}
        onQueryChange={({ query: next }) => query.set(next)}
        items={results().map((result) => ({
          id: rowId(result), label: [result.conversation.title, result.snippet].filter(Boolean).join(", "), group: query().trim() ? undefined : t("list.recent"),
        }))}
        placeholder={t("search.placeholder")}
        accessibilityLabel={t("list.chats")}
        searchAccessibilityLabel={t("list.search")}
        onCancel={props.onClose}
        onHighlightChange={({ highlighted: id }) => {
          highlighted = id?.split(" ")[0];
          onFirst = highlighted === results()[0]?.conversation.id;
        }}
        onSelect={({ id }) => {
          const result = results().find((current) => rowId(current) === id);
          if (!result) return;
          props.store.engine.select(result.conversation.id);
          if (result.messageId) {
            void props.store.engine.reveal(result.conversation.id, result.messageId);
            props.onFound({ conversation: result.conversation.id, messageId: result.messageId, query: query() });
          }
          props.onChosen();
          props.onClose();
        }}
        searchPrefix={<Icon source={icons.search} muted />}
        searchSuffix={<IconButton ghost size="sm" label={t("common.close")} icon={icons.x} onPress={props.onClose} />}
        searchBarClass="flex-row items-center gap-2.5 border-b border-border pl-4 pr-2"
        searchClass="h-12 min-w-0 flex-1 text-sm pointer-coarse:text-base text-foreground placeholder:text-muted-foreground"
        listClass="p-2"
        // The field and the room around the dialog stay, and the line below the list, which grows with the text.
        listStyle={{ maxHeight: Math.min(384, isLow() ? Math.max(56, heightLeft() - 72 - (footer() ? 22 + 16 * fontScale() : 0)) : windowSize().height * 0.88 - 144) }}
        groupClass="px-3 py-1.5 text-xs font-medium text-muted-foreground"
        itemClass="min-h-10 pointer-coarse:min-h-(--touch) justify-center rounded-(--radius-item) px-3 py-2 hover:bg-popover-accent focus:bg-popover-accent active:bg-accent-active"
        renderItem={(entry) => {
          const result = results().find((current) => rowId(current) === entry.id);
          const { id } = result?.conversation ?? {};
          if (id) {
            drawn.set(entry.id, id);
            cleanup(() => drawn.delete(entry.id));
          }
          return (
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="truncate text-sm text-foreground">{result?.conversation.title}</Text>
              <If when={result?.snippet}>{(snippet) => <Text class="truncate text-xs text-muted-foreground">{snippet()}</Text>}</If>
            </View>
          );
        }}
        empty={<Text class="px-4 py-8 text-center text-sm text-muted-foreground">{unfinished() ?? t(query().trim() ? "search.none" : "list.empty")}</Text>}
        footer={<If when={footer()}>{(text) => <Text class="border-t border-border px-4 py-2.5 text-xs text-muted-foreground">{text()}</Text>}</If>}
      />
    </Dialog>
  );
}
