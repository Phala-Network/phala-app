// The web pages that a reply rests on.
import { Text, View } from "nsh";
import { PressTarget } from "../ui";
import type { Source } from "./engine/types";
import { t } from "./i18n";
import { openLink } from "./open-link";

export function SourceList(props: { sources: readonly Source[] }) {
  return (
    <View class="gap-1">
      <Text class="text-xs font-medium text-muted-foreground">{t("webSearch.sources")}</Text>
      <Each of={props.sources} key={({ n }) => n}>{(source) => <SourceLink source={source()} />}</Each>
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
