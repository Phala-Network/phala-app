// Menus as data, so that each platform shows its own: the system's menus of iOS
// and Android, that of a Mac, and for a right click those of the other desktops.
// A browser gives an app no menu, so there, and at a button of Windows and
// Linux, the shared one shows.
import { View, type JSX } from "nsh";
import { Button, ContextMenu, MenuButton, type MenuButtonItem } from "nsh/base";
import { isAvailable as isDesktopApp, Menu as DesktopMenu, type MenuItem as DesktopItem } from "nsh/desktop";
import { Layer } from "./Layer";
import type { IconSource } from "./icons";
import { Menu, MENU, MenuItem, MenuSeparator, MenuText } from "./Menu";
import { popup } from "./motion";
import { isMobileApp } from "./platform";
import { createSystemMenu, hasSystemMenu } from "./system-menu";

export interface Action {
  label: string;
  /** A short fact at its end. */
  value?: string;
  icon?: IconSource;
  /** The SF Symbol of iOS that means the same as `icon`. */
  symbol?: string;
  /** Makes it one choice of its section. */
  checked?: boolean;
  /** It is on or off by itself, whatever else is checked. */
  several?: boolean;
  destructive?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

/** Actions that belong together. A line is drawn between sections. */
export interface ActionSection {
  title?: string;
  detail?: string;
  actions: readonly Action[];
}

type Sections = readonly ActionSection[];

/** The menus of the system have one text for an item. */
const wordsOf = ({ label, value }: Action) => value ? `${label} · ${value}` : label;

const systemItems = (sections: Sections): MenuButtonItem[] => sections.map(({ title, detail, actions }, section) => ({
  id: "", label: [title, detail].filter(Boolean).join(" · "), inline: true, singleSelection: actions.some(({ checked }) => checked !== undefined) && !actions.some(({ several }) => several),
  items: actions.map((action, index) => ({ id: `${section} ${index}`, label: wordsOf(action), icon: action.symbol, checked: action.checked, destructive: action.destructive, disabled: action.disabled })),
}));

function choose(sections: Sections, id: string) {
  const [section, index] = id.split(" ").map(Number);
  sections[section!]?.actions[index!]?.onSelect();
}

const desktopItems = (sections: Sections): DesktopItem[] => sections.flatMap(({ title, detail, actions }, section) => [
  ...(section ? [{ type: "separator" as const }] : []),
  ...(title ? [{ label: [title, detail].filter(Boolean).join(" · "), disabled: true }] : []),
  ...actions.map((action) => ({ label: wordsOf(action), checked: action.checked, destructive: action.destructive, disabled: action.disabled, onSelect: action.onSelect })),
]);

function Items(props: { sections: Sections }) {
  return (
    // By place, as the sections are made anew with whatever they depend on, such as a reply being written.
    <Each of={props.sections} key="index">
      {(section, index) => <>
        <If when={index()}><MenuSeparator /></If>
        <If when={section().title}>{(title) => <MenuText title={title()} detail={section().detail} />}</If>
        <Each of={section().actions} key={({ label }) => label}>
          {(action) => <MenuItem label={action().label} value={action().value} icon={action().icon} checked={action().checked} several={action().several} destructive={action().destructive} disabled={action().disabled} onSelect={() => action().onSelect()} />}
        </Each>
      </>}
    </Each>
  );
}

/** A button that opens a menu. The children are what it shows. */
export function ActionMenu(props: {
  label: string;
  sections: Sections;
  placement?: "top" | "bottom";
  align?: "start" | "end";
  offset?: number;
  /** A `Hint`, where the children are only an icon. */
  tooltip?: JSX.Element;
  class?: string;
  children?: JSX.Element;
}): JSX.Element {
  if (isMobileApp) {
    return (
      <MenuButton accessibilityLabel={props.label} items={systemItems(props.sections)} onSelect={({ id }) => choose(props.sections, id)} class={props.class}>
        {props.children}
      </MenuButton>
    );
  }
  if (hasSystemMenu) {
    const menu = createSystemMenu(() => desktopItems(props.sections));
    return (
      <Button ref={menu.ref} accessibilityLabel={props.label} tooltip={props.tooltip} accessibilityState={{ expanded: menu.open() }} onPress={() => void menu.show()} class={props.class}>
        {props.children}
      </Button>
    );
  }
  return (
    <Menu placement={props.placement} align={props.align} offset={props.offset} trigger={
      <View role="button" focusable accessibilityLabel={props.label} tooltip={props.tooltip} class={props.class}>{props.children}</View>
    }>
      <Items sections={props.sections} />
    </Menu>
  );
}

/** The same actions for a right click, or a finger that rests on `children`. */
export function ActionArea(props: { sections: Sections; children: JSX.Element }): JSX.Element {
  if (isDesktopApp) {
    return <View onContextMenu={({ pagePosition }) => DesktopMenu.popup(desktopItems(props.sections), pagePosition)}>{props.children}</View>;
  }
  return (
    <ContextMenu items={systemItems(props.sections)} onSelect={({ id }) => choose(props.sections, id)} trigger={props.children}
      {...popup(MENU)} backdropClass="bg-neutral-950/40">
      <Layer menu />
      <Items sections={props.sections} />
    </ContextMenu>
  );
}
