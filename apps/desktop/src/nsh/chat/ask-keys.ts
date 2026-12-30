// The keys that open the ask window from anywhere: which they are, and what can be one.
import { type KeyEvent, platform, signal, Storage } from "nsh";

/** The keys of Claude's. On a Mac those change the keyboard layout, and ⌥Space is ChatGPT's. */
export const SUGGESTED = platform.os === "macos" ? "alt+shift+space" : "ctrl+alt+space";
const PLACE = "chat.askKeys";

/** What macOS does with two modifiers and a key. It lets an app have them all the same. */
const MACOS = new Set([
  "cmd+shift+3", "cmd+shift+4", "cmd+shift+5", "cmd+shift+6", "cmd+shift+q", "cmd+alt+space", "cmd+alt+d", "cmd+alt+h", "cmd+alt+m", "cmd+alt+w",
  "cmd+ctrl+space", "cmd+ctrl+d", "cmd+ctrl+f", "cmd+ctrl+q", "ctrl+alt+space",
]);

const chosen = signal("");
/** Empty until the user wants it: then no key is taken from other apps. */
export const askKeys = {
  value: () => chosen(),
  set(keys: string) {
    chosen.set(keys);
    void (keys ? Storage.setItem(PLACE, keys) : Storage.removeItem(PLACE)).catch(() => {});
  },
  async restore() {
    chosen.set(await Storage.getItem(PLACE).catch(() => null) ?? "");
  },
};

/** Whether the system gave the keys to the app. */
export const refused = signal(false);

/** The keys while they are chosen: the ones there are would open the window. */
export const choosing = signal(false);

/** What was pressed as a shortcut. Without `keys` it cannot be one; `system`: as macOS uses it. Nothing while only modifiers are down. */
export function shortcutOf({ key, code, modifiers }: KeyEvent): { keys: string } | { system?: string } | undefined {
  if (["Shift", "Control", "Alt", "AltGraph", "Meta", "CapsLock"].includes(key)) return undefined;
  const { platform: command, control, alt, shift, altGraph } = modifiers;
  const pressed = [command && "cmd", control && "ctrl", alt && "alt", shift && "shift"].filter((name) => name !== false);
  // With Option a Mac reports the character that types, so the place of the key says which it is.
  const name = key === " " || code === "Space" ? "space" : /^([a-z0-9]|f\d+)$/i.test(key) ? key.toLowerCase() : /^(?:Key|Digit)(.)$/.exec(code)?.[1]?.toLowerCase();
  // Apps and systems use one modifier for themselves, and AltGr types.
  if (!name || altGraph || pressed.length < 2) return {};
  const keys = [...pressed, name].join("+");
  return platform.os === "macos" && MACOS.has(keys) ? { system: keys } : { keys };
}
