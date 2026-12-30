// A small window that takes a question from anywhere on the desktop and asks it in a new chat.
import { cleanup, effect, platform, signal, untracked, View } from "nsh";
import { currentWindow, GlobalShortcut, type MenuItem, Window } from "nsh/desktop";
import { IconButton, icons } from "../ui";
import { t } from "./i18n";
import { MessageInput } from "./MessageInput";
import { askAnywhere } from "./preferences";

/** The keys of Claude's. On a Mac those change the keyboard layout, and ⌥Space is ChatGPT's. */
export const ASK_KEYS = platform.os === "macos" ? "alt+shift+space" : "ctrl+alt+space";
const ID = "ask";

/** Where questions go: the chat page there is. */
const taker = signal<((question: string) => void) | undefined>(undefined);
/** Stays while the window is closed, and until it is asked. */
const question = signal("");
/** Whether the app can be asked from anywhere, and whether another app has the keys. */
const offer = signal<"offered" | "refused" | undefined>(undefined);
export const askOffer = () => offer();

/** Asks `ask` while the page that calls this is there. */
export function takeQuestions(ask: (question: string) => void) {
  taker.set(ask);
  cleanup(() => { if (untracked(taker) === ask) taker.set(undefined); });
}

/** Listens to the keys while the setting is on, and returns the tray's entry. `show` brings the chat's page to the front. */
export function askEntry(show: () => void): () => MenuItem {
  const open = () => {
    if (!taker()) return show();
    Window.open(() => <AskWindow show={show} />, {
      id: ID, kind: "popup", title: t("ask.title"), defaultSize: { width: 640, height: 56 }, sizeToContent: "height", defaultPosition: "center",
      transparent: true, closeOnEscape: true, closeOnBlur: true,
    }).focus();
  };
  offer.set("offered");
  effect(() => {
    if (askAnywhere.value() === "off") return;
    let wanted = true;
    const settle = (taken: boolean) => { if (wanted) offer.set(taken ? "offered" : "refused"); };
    GlobalShortcut.register(ASK_KEYS, () => { const shown = Window.get(ID); if (shown) shown.close(); else open(); }).then(settle, () => settle(false));
    return () => {
      wanted = false;
      GlobalShortcut.unregister(ASK_KEYS);
      offer.set("offered");
    };
  });
  return () => ({ label: t("ask.title"), onSelect: open });
}

function AskWindow(props: { show: () => void }) {
  const win = currentWindow();
  const send = () => {
    const ask = taker();
    const text = question().trim();
    if (!ask || !text) return;
    question.set("");
    win.close();
    ask(text);
    props.show();
  };
  return (
    <View class="flex-row items-end gap-1 rounded-3xl border border-input bg-card p-1.5">
      <View class="min-w-0 flex-1">
        <MessageInput autoFocus label={t("ask.title")} value={question()} onChange={question.set} onSubmit={send} />
      </View>
      <IconButton primary label={t("composer.send")} icon={icons.arrowUp} disabled={!question().trim()} onPress={send} />
    </View>
  );
}
