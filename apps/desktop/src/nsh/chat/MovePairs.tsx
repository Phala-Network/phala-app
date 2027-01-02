// What a plan does with each file: where from and where to, by name. Every device shows it in a reply.
import { Text, View, type ViewRef } from "nsh";
import { shownPath } from "./engine/hidden";
import { t } from "./i18n";

/** A path, as it is shown, with what it is. An arrow would not do, as a name may have one. */
export function NamedPath(props: { label: string; path: string }) {
  return (
    <View class="flex-row items-start gap-2">
      <Text class="w-12 shrink-0 text-xs leading-5 text-muted-foreground">{props.label}</Text>
      <Text class="min-w-0 flex-1 select-text text-sm leading-5 text-foreground">{props.path}</Text>
    </View>
  );
}

export function MovePairs(props: { of: readonly { from: string; to: string }[]; /** The last one. */ end?: (view: ViewRef) => void }) {
  return (
    <View>
      <Each of={props.of} key="index">
        {(pair, index) => (
          <View ref={(view) => { if (index() === props.of.length - 1) props.end?.(view); }} testID="move" class={`py-2 ${index() ? "border-t border-border" : ""}`}>
            <NamedPath label={t("move.from")} path={shownPath(pair().from)} />
            <NamedPath label={t("move.to")} path={shownPath(pair().to)} />
          </View>
        )}
      </Each>
    </View>
  );
}
