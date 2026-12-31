import { safeAreaInsets, Text, View, type JSX } from "nsh";
import { Menu as BaseMenu, MenuItem as BaseItem, MenuSeparator as BaseSeparator } from "nsh/base";
import { toneColor } from "./Display";
import { HistoryStep } from "./HistoryStep";
import { Icon } from "./Icon";
import { icons, type IconSource } from "./icons";
import { popup } from "./motion";

/** A list of actions: a popup at its trigger, or a sheet from the bottom on phones. */
export function Menu(props: {
  trigger: JSX.Element;
  placement?: "top" | "bottom";
  align?: "start" | "end";
  children?: JSX.Element;
}): JSX.Element {
  const insets = safeAreaInsets();
  return (
    <BaseMenu
      trigger={props.trigger}
      placement={props.placement}
      align={props.align}
      offset={4}
      margin={8}
      {...popup("max-h-[80%] min-w-52 max-w-full gap-0.5 rounded-(--radius-popup) border border-border bg-popover p-1 shadow-lg")}
      backdropClass="bg-neutral-950/40"
    >
      <HistoryStep />
      {props.children}
      {/* The sheet reaches the screen's edge; its last item stays above the home indicator. */}
      <If when={insets().bottom}>{(height) => <View style={{ height: height() }} />}</If>
    </BaseMenu>
  );
}

const ITEM = "group min-h-(--height-item) pointer-coarse:min-h-(--touch) flex-row items-center gap-2.5 rounded-(--radius-item) px-3 py-1.5 hover:bg-popover-accent focus:bg-popover-accent active:bg-accent-active disabled:opacity-50 data-destructive:hover:bg-destructive/10 data-destructive:focus:bg-destructive/10 data-destructive:active:bg-destructive/20";

/** `checked` makes it one choice of a group, with a check at its end. */
export function MenuItem(props: {
  label: string;
  /** A short fact at its end. */
  value?: string;
  icon?: IconSource;
  mark?: JSX.Element;
  checked?: boolean;
  destructive?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}): JSX.Element {
  return (
    <BaseItem
      class={ITEM}
      accessibilityLabel={[props.label, props.value].filter(Boolean).join(", ")}
      role={props.checked === undefined ? undefined : "menuitemradio"}
      checked={props.checked}
      destructive={props.destructive}
      disabled={props.disabled}
      onSelect={() => props.onSelect()}
    >
      {props.mark}
      <If when={props.icon}>{(icon) => <Icon source={icon()} color={props.destructive ? toneColor("danger") : undefined} />}</If>
      <Text class={`min-w-0 flex-1 truncate text-sm ${props.destructive ? "text-destructive" : "text-popover-foreground"}`}>{props.label}</Text>
      <If when={props.value}><Text class="max-w-36 shrink-0 truncate text-sm text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>{props.value}</Text></If>
      <If when={props.checked}><Icon source={icons.check} /></If>
    </BaseItem>
  );
}

export function MenuSeparator() {
  return <BaseSeparator class="mx-2 my-1 h-px bg-border" />;
}

/** Text between items: a heading, or what the menu is about. */
export function MenuText(props: { title: string; detail?: string }) {
  return (
    // The name of a group, as a menu may hold nothing but items and groups.
    <View role="group" accessibilityLabel={[props.title, props.detail].filter(Boolean).join(", ")} class="px-3 py-1.5">
      <View accessibilityElementsHidden class="gap-0.5">
        <Text class="truncate text-xs font-medium text-muted-foreground">{props.title}</Text>
        <If when={props.detail}><Text class="text-xs text-muted-foreground">{props.detail}</Text></If>
      </View>
    </View>
  );
}
