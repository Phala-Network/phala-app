import { signal, Text, View, type JSX } from "nsh";
import { PressTarget } from "./Button";
import { Icon } from "./Icon";
import { icons } from "./icons";

/** What most people need not see, under a label that opens it. */
export function Disclosure(props: { label: string; /** Under a page's centered text. */ centered?: boolean; children?: JSX.Element }): JSX.Element {
  const open = signal(false);
  return (
    <View class="gap-3">
      <PressTarget accessibilityLabel={props.label} accessibilityState={{ expanded: open() }} onPress={() => open.set(!open())}
        class="min-h-8 pointer-coarse:min-h-(--touch) flex-row items-center gap-1 rounded-(--radius-control)" classList={{ "self-start": !props.centered, "self-center": !!props.centered }}>
        <Text class="text-sm font-medium text-foreground">{props.label}</Text>
        <Icon source={open() ? icons.chevronDown : icons.chevronRight} size={14} muted />
      </PressTarget>
      <If when={open()}>{props.children}</If>
    </View>
  );
}
