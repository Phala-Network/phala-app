import { Text, View, type JSX } from "nsh";

/** A row of a `Section`: what it is, and what can be done with it. */
export function SettingRow(props: { title: string; description?: string; mark?: JSX.Element; last?: boolean; /** Puts a long button below the text where both do not fit. */ wrap?: boolean; children?: JSX.Element }) {
  return (
    <View class="min-h-(--height-row) flex-row items-center gap-3 px-4 py-2.5" classList={{ "border-b border-border": !props.last, "flex-wrap": Boolean(props.wrap) }}>
      {props.mark}
      <View class="min-w-0 flex-1 gap-0.5" classList={{ "basis-48": Boolean(props.wrap) }}>
        <Text class="text-sm font-medium text-foreground">{props.title}</Text>
        <If when={props.description}><Text class="text-xs leading-4 text-muted-foreground">{props.description}</Text></If>
      </View>
      {props.children}
    </View>
  );
}
