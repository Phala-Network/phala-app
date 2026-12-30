import { effect } from "nsh";
import type { ChatStore } from "./store";

/** The chat this browser tab shows, for a reload. A new tab has none and opens a new chat. */
const SELECTED = "chat.selected";
const tab = typeof sessionStorage === "undefined" ? undefined : sessionStorage;

export const lastSelected = () => tab?.getItem(SELECTED) ?? undefined;

export const rememberSelected = (store: ChatStore) => effect(() => {
  const { id, temporary, messages: { length } } = store.selected();
  if (store.history().state !== "ready") return;
  if (length && !temporary) tab?.setItem(SELECTED, id);
  else tab?.removeItem(SELECTED);
});
