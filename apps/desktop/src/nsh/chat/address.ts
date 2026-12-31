// The open chat in the address of the web client, `/#<id>`, so that the browser's
// back and forward go between chats. A fragment is never sent to the server. A new
// chat and a temporary one are at `/`.
import { cleanup, computed, effect, platform, signal, untracked, UrlScheme } from "nsh";
import { hasHistoryStep } from "../ui/HistoryStep";
import { notify } from "../ui/Notifications";
import { t } from "./i18n";
import type { ChatStore } from "./store";

/** The chat that the address names. Elsewhere the app's address is the link that opened it. */
export const namedChat = () => (platform.os === "web" && UrlScheme.url()?.split("#")[1]) || undefined;

/** The open chat, if it is one that can be opened again. */
export function savedChat(store: ChatStore) {
  const { id, temporary, messages, body } = store.selected();
  return !temporary && (messages.length || body) ? id : undefined;
}

/** For a client that is the whole page. `asked` is the chat that an address named at the start. */
export function followAddress(store: ChatStore, asked?: string) {
  if (platform.os !== "web") return;
  const find = (id: string) => store.engine.state().conversations.find((chat) => chat.id === id);
  const loaded = signal(false);
  void store.loaded.then(() => loaded.set(true));
  const ready = computed(() => loaded() && store.history().state === "ready");
  /** Where to go once the chats are read. Without an id to a new chat. */
  const going = signal<{ id?: string } | undefined>(asked ? { id: asked } : undefined);
  /** The chat that was open when it was deleted or put away. Its step can still be there, below a sheet. */
  let left: string | undefined;
  /** The chat of the step that the browser is at. */
  let shown: string | undefined;

  const go = (id?: string) => {
    if (id && find(id) && id !== left) return store.engine.select(id);
    if (id && id !== left) notify(t("page.notHere"), "neutral");
    UrlScheme.setUrl("/");
    store.engine.create();
  };
  let started = false;
  effect(() => {
    const to = going();
    if (!to || !ready() || (to.id && !find(to.id) && store.history().behind)) return;
    untracked(() => {
      // What was written before the chats were read stays in view.
      if (started || !(store.messages().length || store.unsent.written())) go(to.id);
      // The browser went there, so it is no new step.
      shown = store.selected().id;
      going.set(undefined);
    });
  });
  const follow = () => going.set({ id: namedChat() });
  cleanup(UrlScheme.on("change", follow));
  // A step from before the page was loaded again.
  cleanup(UrlScheme.on("open", follow));

  const open = computed(() => store.selected().id);
  const saved = computed(() => savedChat(store));
  effect(() => {
    const [id, next] = [open(), saved()];
    if (!ready() || going() || hasHistoryStep()) return;
    untracked(() => {
      const before = namedChat();
      const chat = before && find(before);
      const gone = !next && before && (!chat || chat.archived || chat.binnedUntil);
      const restored = !before && next === left;
      if (gone) left = before;
      else if (next === left) left = undefined;
      // A new chat gets its address with the first message, and that is no step.
      const push = started && id !== shown && !gone && !restored;
      UrlScheme.setUrl(next ? `/#${next}` : "/", { history: push ? "push" : "replace" });
      shown = id;
      started = true;
    });
  });
  // Signed out or locked. The tab still knows the chat, unless it was to forget it.
  cleanup(() => UrlScheme.setUrl("/"));
}
