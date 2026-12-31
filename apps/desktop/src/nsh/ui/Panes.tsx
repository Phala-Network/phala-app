// The parts of the settings, the same in the app and on the web: their names in
// a column beside the open one, or without the room, a list that opens one at a time.
import { effect, Scroll, Text, View, type JSX } from "nsh";
import { Tab, Tabs } from "nsh/base";
import { IconButton, LIT, LIT_PLACE, PressTarget } from "./Button";
import { Icon } from "./Icon";
import { icons, type IconSource } from "./icons";

export interface Pane<Name extends string> { name: Name; title: () => string; icon: IconSource }

/** The width of the column. */
export const PANES = 192;
/** Whether the column fits beside a part, in a place this wide. */
export const panesFit = (width: number) => width >= 640;

/** A row of the list was pressed, so the keyboard goes along to the way back. */
let chosen = false;

/** The way from a part to the list. Whatever holds the parts has it in its head, before the name of the open one. */
export function PaneBack(props: { label: string; onPress: () => void }): JSX.Element {
  return <IconButton ghost ref={(button) => { if (chosen) requestAnimationFrame(() => button.focus()); chosen = false; }} label={props.label} icon={icons.chevronLeft} onPress={props.onPress} />;
}

export function Panes<Name extends string>(props: {
  /** Names the column, and the list. */
  label: string;
  panes: readonly Pane<Name>[];
  column: boolean;
  /** The open one. Without one the list shows, or the first beside the column. */
  value: Name | undefined;
  onChange: (name: Name | undefined) => void;
  /** It scrolls by itself. */
  view: (name: Name) => JSX.Element;
}): JSX.Element {
  const shown = () => props.panes.find(({ name }) => name === props.value) ?? (props.column ? props.panes[0] : undefined);
  /** Its row has the keyboard again when the list comes back. */
  let last: Name | undefined;
  effect(() => { if (props.value) last = props.value; });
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
        <Scroll class="min-h-0 flex-1" keyboardShouldPersistTaps="handled">
          <View role="group" accessibilityLabel={props.label} class="px-2 py-2">
            <Each of={props.panes} key={({ name }) => name}>
              {(pane) => (
                <PressTarget ref={(row) => { if (last === pane().name) requestAnimationFrame(() => row.focus()); }} accessibilityLabel={pane().title()} onPress={() => { chosen = true; props.onChange(pane().name); }}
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
          {/* Each starts at its top. */}
          <Each of={props.panes.filter((pane) => pane === shown()).map(({ name }) => name)}>{(name) => <>{props.view(name())}</>}</Each>
        </View>
      </If>
    </View>
  );
}
