// Keyboard shortcuts.
import { cleanup, effect, keymap, platform, signal, Text, untracked, View } from "nsh";
import type { MenuItem } from "nsh/desktop";
import { Section, Sheet } from "../ui";
import { t, type TextKey } from "./i18n";
import { enterSends } from "./preferences";

interface Commands {
  search: () => void;
  /** Finds text in the open chat. */
  find: () => void;
  create: () => void;
  copyReply: () => void;
  focusMessage: () => void;
  shortcuts: () => void;
  sidebar: () => void;
  /** Absent where the app around the chat has settings of its own. */
  settings?: () => void;
}

/** As in Gmail. It works while text is selected. */
export const QUOTE_KEYS = "mod+shift+9";

/** As in LobeHub, but only in the empty message field: Option+R types ® on a Mac. Those of LibreChat for this and for editing, mod+shift+e and mod+shift+i, belong to Firefox and Edge. */
export const REGENERATE_KEYS = "alt+r";
/** As in Open WebUI: there, too, where it has nothing else to do. */
export const EDIT_LAST_KEYS = "up";

const KEYS = {
  search: "mod+k", find: "mod+f", create: "mod+shift+o", copyReply: "mod+shift+c", focusMessage: "shift+escape", settings: "mod+,", shortcuts: "mod+/", sidebar: "mod+shift+s",
} as const satisfies Record<keyof Commands, string>;

/** In the order of the menu. */
const IN_MENU = ["create", "search", "find", "copyReply", "shortcuts"] as const satisfies readonly (keyof Commands)[];
/** The commands of the chat page there is, and whether the menu bar offers them. It then has their keys, too. */
const commandsNow = signal<Commands | undefined>(undefined);
const menuShown = signal(false);

/** The chat's menu in the menu bar of macOS. `show` brings the page to the front, from where it does the rest. */
export function chatMenu(show: () => void): MenuItem {
  menuShown.set(true);
  const commands = commandsNow();
  const item = (name: typeof IN_MENU[number]): MenuItem => ({
    label: t(`menu.${name}`), shortcut: KEYS[name], disabled: !commands,
    onSelect: () => { show(); requestAnimationFrame(() => commands?.[name]()); },
  });
  const [create, search, find, ...others] = IN_MENU;
  return { label: t("menu.title"), submenu: [item(create), item(search), item(find), { type: "separator" }, ...others.map(item)] };
}

/** What the sidebar offers works wherever it shows. */
const EVERYWHERE: readonly (keyof Commands)[] = ["create", "search", "sidebar"];

/** Binds them while `active` says so: a page that is hidden must not take keys from the one shown. */
export function bindShortcuts(commands: Commands, active: () => boolean) {
  effect(() => untracked(() => commandsNow.set(commands)));
  cleanup(() => { if (untracked(commandsNow) === commands) commandsNow.set(undefined); });
  effect(() => {
    const shown = active();
    for (const name of Object.keys(KEYS) as (keyof Commands)[]) {
      const run = commands[name];
      if (run && (shown || EVERYWHERE.includes(name)) && !(menuShown() && (IN_MENU as readonly string[]).includes(name))) keymap.bind(KEYS[name], run, { when: "always" });
    }
    // The keys of GNOME for it, beside those of ChatGPT.
    if (shown && platform.os === "linux") keymap.bind("ctrl+shift+/", commands.shortcuts, { when: "always" });
  });
}

/** Whether there is a keyboard to use them with. */
export const hasKeyboard = () => platform.desktop;

/** For who has Enter add a line. */
export const SEND_KEYS = "mod+enter";

interface Row {
  keys: string;
  text: TextKey;
}

const GROUPS: readonly { title: TextKey; rows: () => readonly Row[] }[] = [
  { title: "keys.group.message", rows: () => [
    { keys: enterSends() ? "enter" : SEND_KEYS, text: "keys.send" },
    { keys: enterSends() ? "shift+enter" : "enter", text: "keys.newLine" },
    { keys: "escape", text: "keys.stop" },
    { keys: KEYS.focusMessage, text: "keys.focus" },
    { keys: EDIT_LAST_KEYS, text: "keys.editLast" },
    { keys: REGENERATE_KEYS, text: "keys.regenerate" },
    { keys: KEYS.copyReply, text: "keys.copyReply" },
    { keys: QUOTE_KEYS, text: "keys.quote" },
  ] },
  { title: "keys.group.chats", rows: () => [
    { keys: KEYS.create, text: "page.newChat" },
    { keys: KEYS.search, text: "list.search" },
    { keys: KEYS.find, text: "find.title" },
    { keys: "right", text: "keys.chatMenu" },
  ] },
  { title: "keys.group.app", rows: () => [
    { keys: KEYS.sidebar, text: "page.sidebar" },
    { keys: KEYS.settings, text: "common.settings" },
    { keys: KEYS.shortcuts, text: "keys.title" },
  ] },
];

export function ShortcutsSheet(props: { onClose: () => void }) {
  return (
    <Sheet open title={t("keys.title")} onClose={props.onClose}>
      <View class="gap-6">
        <Each of={GROUPS}>
          {(group) => (
            <Section title={t(group().title)}>
              <Each of={group().rows()} key={({ keys }) => keys}>
                {(row, index) => (
                  <View class="min-h-11 flex-row items-center gap-3 py-2" classList={{ "border-b border-border": index() < group().rows().length - 1 }}>
                    <Text class="min-w-0 flex-1 text-sm text-foreground">{t(row().text)}</Text>
                    <Text class="rounded-md border border-border bg-muted px-2 py-0.5 text-xs font-medium text-foreground">{keymap.label(row().keys)}</Text>
                  </View>
                )}
              </Each>
            </Section>
          )}
        </Each>
      </View>
    </Sheet>
  );
}
