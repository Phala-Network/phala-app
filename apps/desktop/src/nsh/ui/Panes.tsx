// The parts of the settings, the same in the app and on the web: their names in
// a column beside the open one, or without the room, a list that opens one at a time.
import { Scroll, Text, View, type JSX, type ViewRef } from "nsh";
import { Tab, Tabs } from "nsh/base";
import { IconButton, LIT, LIT_PLACE, PressTarget } from "./Button";
import { Icon } from "./Icon";
import { icons, type IconSource } from "./icons";

export interface Pane<Name extends string> { name: Name; title: () => string; icon: IconSource }

/** The width of the column. */
export const PANES = 192;
/** Whether the column fits beside a part, in a place this wide. */
export const panesFit = (width: number) => width >= 640;

export function Panes<Name extends string>(props: {
  /** Names the column, and the list. */
  label: string;
  /** The way from a part to the list. */
  back: string;
  panes: readonly Pane<Name>[];
  column: boolean;
  /** The open one. Without one the list shows, or the first beside the column. */
  value: Name | undefined;
  onChange: (name: Name | undefined) => void;
  /** It scrolls by itself. */
  view: (name: Name) => JSX.Element;
}): JSX.Element {
  const shown = () => props.panes.find(({ name }) => name === props.value) ?? (props.column ? props.panes[0] : undefined);
  // Where one page takes the place of another, the keyboard goes along.
  let from: Name | "list" | undefined;
  const focus = (ref: ViewRef, came: boolean) => { if (came) { from = undefined; requestAnimationFrame(() => ref.focus()); } };
  return (
    <View class="min-h-0 flex-1" classList={{ "flex-row": props.column }}>
      <If when={props.column}>
        <Scroll class="shrink-0 grow-0 border-r border-border" style={{ width: PANES }}>
          <Tabs accessibilityLabel={props.label} orientation="vertical" class="gap-0.5 p-2">
            <Each of={props.panes} key={({ name }) => name}>
              {(pane) => {
                const open = () => shown()?.name === pane().name;
                return (
                  <Tab selected={open()} onPress={() => props.onChange(pane().name)} classList={{ "bg-accent": open(), [LIT_PLACE]: !open() }}
                    class="min-h-(--height-nav) pointer-coarse:min-h-(--touch) flex-row items-center gap-2.5 rounded-(--radius-nav) px-3 py-1 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                    <Icon source={pane().icon} muted={!open()} />
                    <Text class="min-w-0 flex-1 text-sm text-foreground" classList={{ "font-medium": open() }}>{pane().title()}</Text>
                  </Tab>
                );
              }}
            </Each>
          </Tabs>
        </Scroll>
      </If>
      <If when={shown()} else={
        <Scroll class="min-h-0 flex-1">
          <View role="group" accessibilityLabel={props.label} class="px-2 py-2">
            <Each of={props.panes} key={({ name }) => name}>
              {(pane) => (
                <PressTarget ref={(row) => focus(row, from === pane().name)} accessibilityLabel={pane().title()} onPress={() => { from = "list"; props.onChange(pane().name); }}
                  class={`min-h-(--height-row) flex-row items-center gap-3 rounded-(--radius-item) px-3 ${LIT}`}>
                  <Icon source={pane().icon} muted />
                  <Text class="min-w-0 flex-1 text-sm font-medium text-foreground">{pane().title()}</Text>
                  <Icon source={icons.chevronRight} muted />
                </PressTarget>
              )}
            </Each>
          </View>
        </Scroll>
      }>
        <View class="min-h-0 min-w-0 flex-1">
          <If when={!props.column}>
            <View class="flex-row items-center gap-1 border-b border-border px-2 py-1">
              <IconButton ghost ref={(button) => focus(button, from === "list")} label={props.back} icon={icons.chevronLeft} onPress={() => { from = shown()?.name; props.onChange(undefined); }} />
              <Text role="header" class="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{shown()?.title() ?? ""}</Text>
            </View>
          </If>
          {/* Each starts at its top. */}
          <Each of={props.panes.filter((pane) => pane === shown()).map(({ name }) => name)}>{(name) => <>{props.view(name())}</>}</Each>
        </View>
      </If>
    </View>
  );
}
