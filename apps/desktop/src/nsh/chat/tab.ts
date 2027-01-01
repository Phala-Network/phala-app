import { cleanup, computed, effect, untracked } from "nsh";
import { namedChat, savedChat } from "./address";
import type { ChatStore } from "./store";
import type { Places } from "./Transcript";

/** The chat shown last, for a tab that reloads and an app that is unlocked. A new tab or start opens a new chat. With `#` it was not shown yet: an address named it. */
const SELECTED = "chat.selected";
/** Where its reader left that chat before its end: the id of the message at the top, and how far into it. */
const PLACE = "chat.place";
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

export function forgetSelected() {
  tab.removeItem(SELECTED);
  tab.removeItem(PLACE);
}

export const rememberSelected = (store: ChatStore) => effect(() => {
  const id = savedChat(store);
  if (store.history().state !== "ready" || store.opening()) return;
  if (id) tab.setItem(SELECTED, id);
  else tab.removeItem(SELECTED);
});

/** The places in the chats while this runs. That of the open chat also outlasts a reload of the tab, as phones do to one left for a while. */
export function tabPlaces(store: ChatStore): Places {
  /** Once it is known which chat is open. */
  const open = computed(() => store.history().state === "ready" && !store.opening() ? { id: savedChat(store) } : undefined);
  const keep = (place?: { messageId: string; offset: number }) => {
    if (place) tab.setItem(PLACE, `${place.messageId} ${Math.round(place.offset)}`);
    else tab.removeItem(PLACE);
  };
  const isOpen = (id: string) => untracked(open)?.id === id;
  class TabPlaces extends Map<string, { messageId: string; offset: number }> {
    override set(id: string, place: { messageId: string; offset: number }) {
      if (isOpen(id)) keep(place);
      return super.set(id, place);
    }
    override delete(id: string) {
      if (isOpen(id)) keep();
      return super.delete(id);
    }
  }
  const places = new TabPlaces();
  const [last, kept] = [tab.getItem(SELECTED), tab.getItem(PLACE)?.split(" ")];
  if (last && kept?.[0]) places.set(last, { messageId: kept[0], offset: Number(kept[1]) || 0 });
  effect(() => {
    const chat = open();
    if (chat) keep(chat.id ? places.get(chat.id) : undefined);
  });
  // Signed out or locked. A reload does not come here.
  cleanup(() => keep());
  return places;
}
