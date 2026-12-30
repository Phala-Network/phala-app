// Keyboard shortcuts. The keys are those of ChatGPT, so nobody learns new ones.
import { effect, keymap, platform, Text, View } from "nsh";
import { Sheet } from "../ui";
import { t, type TextKey } from "./i18n";

export interface Commands {
  search: () => void;
  /** Finds text in the open chat. */
  find: () => void;
  create: () => void;
  copyReply: () => void;
  focusMessage: () => void;
  shortcuts: () => void;
  /** Absent where the app around the chat has settings of its own. */
  settings?: () => void;
}

/** As in Gmail. It works while text is selected. */
export const QUOTE_KEYS = "mod+shift+9";

const KEYS = {
  search: "mod+k", find: "mod+f", create: "mod+shift+o", copyReply: "mod+shift+c", focusMessage: "shift+escape", settings: "mod+,", shortcuts: "mod+/",
} as const satisfies Record<keyof Commands, string>;

/** Binds them while `active` says so: a page that is hidden must not take keys from the one shown. */
export function bindShortcuts(commands: Commands, active: () => boolean) {
  effect(() => {
    if (!active()) return;
    for (const name of Object.keys(KEYS) as (keyof Commands)[]) {
      const run = commands[name];
      if (run) keymap.bind(KEYS[name], run, { when: "always" });
    }
  });
}

/** Whether there is a keyboard to use them with. */
export const hasKeyboard = () => platform.desktop;

const ROWS: readonly { keys: string; text: TextKey }[] = [
  { keys: "enter", text: "keys.send" },
  { keys: "shift+enter", text: "keys.newLine" },
  { keys: "escape", text: "keys.stop" },
  { keys: KEYS.focusMessage, text: "keys.focus" },
  { keys: KEYS.copyReply, text: "keys.copyReply" },
  { keys: QUOTE_KEYS, text: "keys.quote" },
  { keys: KEYS.create, text: "page.newChat" },
  { keys: KEYS.search, text: "list.search" },
  { keys: KEYS.find, text: "find.title" },
  { keys: KEYS.settings, text: "common.settings" },
  { keys: KEYS.shortcuts, text: "keys.title" },
];

export function ShortcutsSheet(props: { settings: boolean; onClose: () => void }) {
  const rows = () => ROWS.filter(({ keys }) => props.settings || keys !== KEYS.settings);
  return (
    <Sheet open title={t("keys.title")} onClose={props.onClose}>
      <View class="overflow-hidden rounded-(--radius-group) border border-border">
        <Each of={rows()} key={({ keys }) => keys}>
          {(row, index) => (
            <View class="min-h-11 flex-row items-center gap-3 px-4 py-2" classList={{ "border-b border-border": index() < rows().length - 1 }}>
              <Text class="min-w-0 flex-1 text-sm text-foreground">{t(row().text)}</Text>
              <Text class="rounded-md border border-border bg-muted px-2 py-0.5 text-xs font-medium text-foreground">{keymap.label(row().keys)}</Text>
            </View>
          )}
        </Each>
      </View>
    </Sheet>
  );
}
