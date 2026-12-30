import { effect } from "nsh";
import type { ChatStore } from "./store";

/** The chat shown last, for a tab that reloads and an app that is unlocked. A new tab or start opens a new chat. */
const SELECTED = "chat.selected";
const shown = new Map<string, string>();
const tab = typeof sessionStorage !== "undefined" ? sessionStorage : {
  getItem: (key: string) => shown.get(key), setItem: (key: string, id: string) => void shown.set(key, id), removeItem: (key: string) => void shown.delete(key),
};

export const lastSelected = () => tab.getItem(SELECTED) ?? undefined;

export const forgetSelected = () => void tab.removeItem(SELECTED);

export const rememberSelected = (store: ChatStore) => effect(() => {
  const { id, temporary, messages: { length } } = store.selected();
  if (store.history().state !== "ready") return;
  if (length && !temporary) tab.setItem(SELECTED, id);
  else tab.removeItem(SELECTED);
});
