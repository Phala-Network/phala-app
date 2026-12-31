import { effect } from "nsh";
import { namedChat, savedChat } from "./address";
import type { ChatStore } from "./store";

/** The chat shown last, for a tab that reloads and an app that is unlocked. A new tab or start opens a new chat. With `#` it was not shown yet: an address named it. */
const SELECTED = "chat.selected";
const shown = new Map<string, string>();
const tab = typeof sessionStorage !== "undefined" ? sessionStorage : {
  getItem: (key: string) => shown.get(key), setItem: (key: string, id: string) => void shown.set(key, id), removeItem: (key: string) => void shown.delete(key),
};

export const lastSelected = () => namedChat() ?? tab.getItem(SELECTED)?.replace("#", "");

/** The chat that an address named, maybe before a sign-in. */
export const askedChat = () => namedChat() ?? tab.getItem(SELECTED)?.split("#")[1];

/** Before the page goes to a sign-in, which comes back without the chat in the address. */
export function keepSelected() {
  const id = namedChat();
  if (id && id !== tab.getItem(SELECTED)) tab.setItem(SELECTED, `#${id}`);
}

export const forgetSelected = () => void tab.removeItem(SELECTED);

export const rememberSelected = (store: ChatStore) => effect(() => {
  const id = savedChat(store);
  if (store.history().state !== "ready" || store.opening()) return;
  if (id) tab.setItem(SELECTED, id);
  else tab.removeItem(SELECTED);
});
