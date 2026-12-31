// What an app with other pages puts around the chat, so that the list of chats is its only sidebar.
import { context, type JSX } from "nsh";

export interface AppPage {
  title: () => string;
  trailing: () => JSX.Element;
  view: () => JSX.Element;
}

/** The cards of Chat itself, one by one. */
export interface ChatParts {
  /** Chats to go on with, or ideas for a new one. */
  start: () => JSX.Element;
  /** What is left to spend, where the account says so. */
  plan: (() => JSX.Element) | undefined;
}

export interface Surround {
  /** The other places of the app, under New chat and Search. */
  places: () => JSX.Element;
  /** Between the list and the account. */
  foot: () => JSX.Element;
  /** Under the message box of a new chat, or on the pages before there is one. `chat` is what Chat has to put there. */
  cards: (chat?: ChatParts) => JSX.Element;
  /** What shows in place of the open chat. Keep each page one object: a new one is mounted anew. */
  page: () => AppPage | undefined;
  /** A chat was chosen. */
  onChat: () => void;
  onSettings: () => void;
  /** For the menu of the account: what this session of the proxy used, if there is one, and the way to all usage. */
  usage: { session: () => string | undefined; open: () => void };
  /** The chat page is there, and brings the sidebar. Returns how to say that it is gone. */
  opened: (chat: { settings: () => void; /** Starts a new chat. */ create: () => void }) => () => void;
}

/** Absent on the web and on phones, where Chat is the whole app. */
export const Around = context<Surround | undefined>(undefined);
