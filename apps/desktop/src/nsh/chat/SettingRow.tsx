import { fontScale, Text, View, type JSX } from "nsh";

/** The least width of the text, at the usual size. */
const TEXT = 144;

/** A row of a `Section`: what it is, and what can be done with it, which goes below the text where that would get too narrow. */
export function SettingRow(props: { title: string; description?: string; mark?: JSX.Element; last?: boolean; children?: JSX.Element }) {
  return (
    <View class="min-h-(--height-row) flex-row flex-wrap items-center gap-x-3 gap-y-2 py-2.5" classList={{ "border-b border-border": !props.last }}>
      {props.mark}
      <View class="min-w-0 flex-1 gap-1" style={{ flexBasis: TEXT * fontScale() }}>
        <Text class="text-sm font-medium text-foreground">{props.title}</Text>
        <If when={props.description}><Text class="text-sm text-muted-foreground">{props.description}</Text></If>
      </View>
      <If when={props.children}>{(buttons) => <View class="max-w-full flex-row flex-wrap items-center gap-2">{buttons()}</View>}</If>
    </View>
  );
}
