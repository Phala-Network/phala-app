// The web pages that a reply rests on.
import { Text, View } from "nsh";
import { LIT_QUIET, PressTarget } from "../ui";
import type { Source } from "./engine/types";
import { t } from "./i18n";
import { openLink } from "./open-link";

/** What was found and not read has no number. */
type Listed = Omit<Source, "n"> & { n?: number };

export function SourceList(props: { sources: readonly Listed[]; title?: string }) {
  return (
    <View class="gap-1">
      <Text class="text-xs font-medium text-muted-foreground">{props.title ?? t("webSearch.sources")}</Text>
      <Each of={props.sources} key={({ n, url }) => n ?? url}>{(source) => <SourceLink source={source()} />}</Each>
    </View>
  );
}

function SourceLink(props: { source: Listed }) {
  const site = () => /^https?:\/\/(?:www\.)?([^/:?#]+)/i.exec(props.source.url)?.[1];
  return (
    <PressTarget role="link" disabled={!site()} accessibilityLabel={`${props.source.n ? `${props.source.n}. ` : ""}${props.source.title}, ${site() ?? ""}`} onPress={() => openLink(props.source.url)}
      class={`-mx-2 min-h-7 pointer-coarse:min-h-(--touch) cursor-pointer flex-row items-center gap-2 rounded-(--radius-control) px-2 ${LIT_QUIET}`}>
      <If when={props.source.n}><Text class="w-5 shrink-0 text-right text-sm tabular-nums text-muted-foreground">{props.source.n}</Text></If>
      <Text class="min-w-0 shrink truncate text-sm text-success">{props.source.title || props.source.url}</Text>
      <Text class="max-w-40 shrink-0 truncate text-xs text-muted-foreground">{site()}</Text>
    </PressTarget>
  );
}
