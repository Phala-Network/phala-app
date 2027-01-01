// The parts of the settings, the same in the app and on the web: their names in
// a column beside the open one, or without the room, a list that opens one at a time.
import { cleanup, effect, Scroll, Text, untracked, View, type JSX, type ViewRef } from "nsh";
import { Tab, Tabs } from "nsh/base";
import { IconButton, LIT, LIT_PLACE, OPEN_PLACE, PressTarget } from "./Button";
import { Icon } from "./Icon";
import { icons, type IconSource } from "./icons";

export interface Pane<Name extends string> { name: Name; title: () => string; icon: IconSource }

/** The width of the column. */
export const PANES = 208;
/** Whether the column fits beside a part, in a place this wide. */
export const panesFit = (width: number) => width >= 640;

/** A row of the list was pressed, so the keyboard goes along to the way back. */
let chosen = false;
/** The way back while there is one. */
let back: ViewRef | undefined;

/** What has the keyboard: one of the names, the way back, or something in the open part. */
let holder: "names" | "back" | "part" | undefined;
let moves = 0;
/** One that is taken away may lose the focus first, so what had it is known for a frame longer. */
const holds = (who: typeof holder) => ({
  onFocusIn: () => { holder = who; moves++; },
  onFocusOut: () => { const at = moves; requestAnimationFrame(() => { if (at === moves) holder = undefined; }); },
});

/** The way from a part to the list. Whatever holds the parts has it in its head, before the name of the open one. */
export function PaneBack(props: { label: string; onPress: () => void }): JSX.Element {
  let own: ViewRef | undefined;
  cleanup(() => { if (back === own) back = undefined; });
  return <View {...holds("back")}><IconButton ghost ref={(button) => { back = own = button; if (chosen) requestAnimationFrame(() => button.focus()); chosen = false; }} label={props.label} icon={icons.chevronLeft} onPress={props.onPress} /></View>;
}

/** The same list opens a pane in a narrow window or pushes a page on a phone. */
export function PaneList<Name extends string>(props: {
  label: string;
  panes: readonly Pane<Name>[];
  onChoose: (name: Name) => void;
  onRow?: (name: Name, row: ViewRef) => void;
}) {
  return (
    <View role="group" accessibilityLabel={props.label} class="px-2 py-2">
      <Each of={props.panes} key={({ name }) => name}>
        {(pane) => (
          <PressTarget ref={(row) => props.onRow?.(pane().name, row)} accessibilityLabel={pane().title()} onPress={() => props.onChoose(pane().name)}
            class={`min-h-(--height-row) flex-row items-center gap-3 rounded-(--radius-item) px-3 ${LIT}`}>
            <Icon source={pane().icon} muted />
            <Text class="min-w-0 flex-1 text-sm font-medium text-foreground">{pane().title()}</Text>
            <Icon source={icons.chevronRight} muted />
          </PressTarget>
        )}
      </Each>
    </View>
  );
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
  /** The column has a ground of its own, in a window or a dialog of the settings alone. Beside the sidebar of the app it has none. */
  toned?: boolean;
  /** The width of the column. */
  columnWidth?: number;
  /** Over the column, and over the open part beside it. */
  columnTop?: () => JSX.Element;
  top?: () => JSX.Element;
}): JSX.Element {
  const shown = () => props.panes.find(({ name }) => name === props.value) ?? (props.column ? props.panes[0] : undefined);
  /** Its row has the keyboard again when the list comes back. */
  let last: Name | undefined;
  effect(() => { if (props.value) last = props.value; });
  // Only what goes away with the other layout hands the keyboard on: a name to itself there or to the way back, and that one, or a part without room, to the name.
  const names = new Map<Name, ViewRef>();
  const named = (name: Name) => (row: ViewRef) => { names.set(name, row); cleanup(() => { if (names.get(name) === row) names.delete(name); }); };
  let before = untracked(() => props.column);
  cleanup(() => { holder = undefined; });
  effect(() => {
    const column = props.column;
    if (column === before) return;
    before = column;
    const listed = !column && !untracked(() => props.value);
    if (!(holder === "names" || (holder === "back" && column) || (holder === "part" && listed))) return;
    const name = untracked(() => shown()?.name) ?? last ?? props.panes[0]?.name;
    requestAnimationFrame(() => (column || listed ? name && names.get(name) : back)?.focus());
  });
  return (
    <View class="min-h-0 flex-1" classList={{ "flex-row": props.column }}>
      <If when={props.column}>
        <View class="shrink-0 grow-0" classList={{ "bg-sidebar": !!props.toned }} {...holds("names")} style={{ width: props.columnWidth ?? PANES }}>{props.columnTop?.()}<Scroll class="min-h-0 flex-1">
          <Tabs accessibilityLabel={props.label} orientation="vertical" class={`gap-0.5 px-2.5 ${props.columnTop ? "py-1" : "py-2.5"}`}>
            <Each of={props.panes} key={({ name }) => name}>
              {(pane) => {
                const open = () => shown()?.name === pane().name;
                return (
                  <Tab ref={named(pane().name)} selected={open()} onPress={() => props.onChange(pane().name)} classList={{ [OPEN_PLACE]: open(), [LIT_PLACE]: !open() }}
                    class="min-h-(--height-nav) pointer-coarse:min-h-(--touch) flex-row items-center gap-3 rounded-(--radius-nav) px-2.5 py-1 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                    <Icon source={pane().icon} />
                    <Text class="min-w-0 flex-1 text-sm text-foreground">{pane().title()}</Text>
                  </Tab>
                );
              }}
            </Each>
          </Tabs>
        </Scroll></View>
      </If>
      <If when={shown()} else={
        <Scroll class="min-h-0 flex-1" keyboardShouldPersistTaps="handled">
          <View {...holds("names")}>
            <PaneList label={props.label} panes={props.panes} onChoose={(name) => { chosen = true; props.onChange(name); }}
              onRow={(name, row) => { named(name)(row); if (last === name) requestAnimationFrame(() => row.focus()); }} />
          </View>
        </Scroll>
      }>
        <View {...holds("part")} class="min-h-0 min-w-0 flex-1">
          {props.column ? props.top?.() : undefined}
          {/* Each starts at its top. */}
          <Each of={props.panes.filter((pane) => pane === shown()).map(({ name }) => name)}>{(name) => <>{props.view(name())}</>}</Each>
        </View>
      </If>
    </View>
  );
}
