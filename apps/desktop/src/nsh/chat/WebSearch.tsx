// Web search: turning it on for a chat, and what a reply shows of each one.
import { Storage, Text, View } from "nsh";
import { Icon, icons, LIT_QUIET, PressTarget, Unfold, WorkingMark } from "../ui";
import { choose } from "../ui/alert";
import type { SearchPart } from "./engine/types";
import { countText, sentences, t } from "./i18n";
import { SourceList } from "./SourceList";
import type { ChatStore } from "./store";

const TOLD = "chat.searchTold";

/** Turns it on for the open chat. The first time on this device it says who gets what. */
export async function turnSearchOn(store: ChatStore) {
  const { id } = store.selected();
  if (!await Storage.getItem(TOLD).catch(() => null)) {
    const { provider, links } = store.features().search!;
    // One question for both, as the same company gets them.
    const both = Boolean(links) && store.settingsState() === "ready" && store.settings().links === undefined;
    if (!await choose({ title: t("webSearch.title"), description: sentences(t("webSearch.first", { provider }), both && t("webSearch.links", { provider })), note: both ? t("links.later") : undefined, cancel: t("common.cancel"), answers: [{ id: "on", label: t("webSearch.turnOn") }] })) return;
    void Storage.setItem(TOLD, "1").catch(() => {});
    if (both) store.engine.setLinks(true);
  }
  if (store.selected().id === id) store.engine.setSearch(true);
}

/** One search of a reply. The query is there word for word, whatever came of it. */
export function WebSearch(props: { part: SearchPart; active: boolean; open: boolean; onToggle: () => void }) {
  const label = () => {
    const { query, sources, results, error } = props.part;
    if (error) return t(`webSearch.${error}`, { query });
    if (!sources) return t(props.active ? "webSearch.running" : "webSearch.unfinished", { query });
    return results ? countText("webSearch.found", results.length, { query }) : countText("webSearch.done", sources.length, { query });
  };
  const sent = () => props.part.error !== "limit" && props.part.error !== "empty";
  return (
    <View class="gap-2">
      <PressTarget disabled={!sent()} accessibilityLabel={label()} accessibilityState={{ expanded: props.open }} onPress={props.onToggle}
        class={`-ml-2 min-h-8 pointer-coarse:min-h-(--touch) max-w-full flex-row items-center gap-1.5 self-start rounded-(--radius-control) px-2 ${LIT_QUIET}`}>
        <If when={props.active && !props.part.sources && !props.part.error} else={<Icon source={icons.globe} size={14} muted />}><WorkingMark working /></If>
        <Text class="min-w-0 shrink text-sm leading-5 text-muted-foreground">{label()}</Text>
        <If when={sent()}><Icon source={props.open ? icons.chevronDown : icons.chevronRight} size={14} muted /></If>
      </PressTarget>
      <If when={props.open && sent()}>
        <Unfold class="gap-3 rounded-(--radius-group) bg-muted px-4 py-3">
          <View class="gap-1">
            <Text class="text-xs font-medium text-muted-foreground">{t("webSearch.sent")}</Text>
            <Text class="select-text text-sm leading-5 text-foreground">{props.part.query}</Text>
            <If when={props.part.shortened}><Text class="text-xs leading-4 text-muted-foreground">{t("webSearch.shortened")}</Text></If>
          </View>
          <If when={props.part.sources?.length}>
            <SourceList sources={props.part.sources!} />
          </If>
          <If when={props.part.results?.length}>
            <SourceList title={t("webSearch.results")} sources={props.part.results!} />
          </If>
        </Unfold>
      </If>
    </View>
  );
}
