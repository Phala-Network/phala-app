import { signal, Text, View, type JSX } from "nsh";
import { PressTarget } from "./Button";
import { Icon } from "./Icon";
import { icons } from "./icons";

/** What most people need not see, under a label that opens it. */
export function Disclosure(props: { label: string; children?: JSX.Element }): JSX.Element {
  const open = signal(false);
  return (
    <View class="gap-3">
      <PressTarget accessibilityLabel={props.label} accessibilityState={{ expanded: open() }} onPress={() => open.set(!open())}
        class="min-h-8 pointer-coarse:min-h-(--touch) flex-row items-center gap-1 self-start rounded-(--radius-control)">
        <Text class="text-sm font-semibold text-foreground">{props.label}</Text>
        <Icon source={open() ? icons.chevronDown : icons.chevronRight} size={14} muted />
      </PressTarget>
      <If when={open()}>{props.children}</If>
    </View>
  );
}
