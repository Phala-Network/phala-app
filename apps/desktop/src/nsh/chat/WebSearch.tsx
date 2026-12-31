// Web search: turning it on for a chat, and what a reply shows of each one.
import { Storage, Text, View } from "nsh";
import { Icon, icons, PressTarget } from "../ui";
import { choose } from "../ui/alert";
import type { SearchPart, Source } from "./engine/types";
import { t } from "./i18n";
import { openLink } from "./open-link";
import type { ChatStore } from "./store";

const TOLD = "chat.searchTold";

/** Turns it on for the open chat. The first time on this device it says who gets what. */
export async function turnSearchOn(store: ChatStore) {
  const { id } = store.selected();
  if (!await Storage.getItem(TOLD).catch(() => null)) {
    const { provider } = store.features().search!;
    if (!await choose({ title: t("webSearch.title"), description: t("webSearch.first", { provider }), cancel: t("common.cancel"), answers: [{ id: "on", label: t("webSearch.turnOn") }] })) return;
    void Storage.setItem(TOLD, "1").catch(() => {});
  }
  if (store.selected().id === id) store.engine.setSearch(true);
}

/** One search of a reply. The query is there word for word, whatever came of it. */
export function WebSearch(props: { part: SearchPart; active: boolean; open: boolean; onToggle: () => void }) {
  const label = () => {
    const { query, sources, error } = props.part;
    if (error) return t(`webSearch.${error}`, { query });
    if (!sources) return t(props.active ? "webSearch.running" : "webSearch.unfinished", { query });
    return t("webSearch.done", { query, count: sources.length });
  };
  const sent = () => props.part.error !== "limit" && props.part.error !== "empty";
  return (
    <View class="gap-2">
      <PressTarget disabled={!sent()} accessibilityLabel={label()} accessibilityState={{ expanded: props.open }} onPress={props.onToggle}
        class="min-h-8 pointer-coarse:min-h-(--touch) max-w-full flex-row items-center gap-1.5 self-start rounded-(--radius-control)">
        <Icon source={icons.globe} size={14} muted />
        <Text class="min-w-0 shrink text-sm leading-5 text-muted-foreground">{label()}</Text>
        <If when={sent()}><Icon source={props.open ? icons.chevronDown : icons.chevronRight} size={14} muted /></If>
      </PressTarget>
      <If when={props.open && sent()}>
        <View class="gap-3 border-l-2 border-border pl-3">
          <View class="gap-1">
            <Text class="text-xs font-medium text-muted-foreground">{t("webSearch.sent")}</Text>
            <Text class="select-text text-sm leading-5 text-foreground">{props.part.query}</Text>
            <If when={props.part.shortened}><Text class="text-xs leading-4 text-muted-foreground">{t("webSearch.shortened")}</Text></If>
          </View>
          <If when={props.part.sources?.length}>
            <View class="gap-1">
              <Text class="text-xs font-medium text-muted-foreground">{t("webSearch.sources")}</Text>
              <Each of={props.part.sources!} key={({ n }) => n}>{(source) => <SourceLink source={source()} />}</Each>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}

function SourceLink(props: { source: Source }) {
  const site = () => /^https?:\/\/(?:www\.)?([^/:?#]+)/i.exec(props.source.url)?.[1];
  return (
    <PressTarget role="link" disabled={!site()} accessibilityLabel={`${props.source.n}. ${props.source.title}, ${site() ?? ""}`} onPress={() => openLink(props.source.url)}
      class="group min-h-8 pointer-coarse:min-h-(--touch) flex-row items-center gap-2 rounded-(--radius-control)">
      <Text class="w-5 shrink-0 text-right text-sm tabular-nums text-muted-foreground">{props.source.n}</Text>
      <Text class="min-w-0 shrink truncate text-sm text-success group-hover:underline">{props.source.title || props.source.url}</Text>
      <Text class="max-w-40 shrink-0 truncate text-xs text-muted-foreground">{site()}</Text>
    </PressTarget>
  );
}
