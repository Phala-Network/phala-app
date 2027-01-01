// What an app with other pages puts around the chat, so that the list of chats is its only sidebar.
import { context, type JSX } from "nsh";
import type { AccountProvider } from "./account-store";
import type { ChatPane } from "./SettingsSheet";

export interface AppPage {
  title: () => string;
  /** In the head in place of the title. */
  heading?: () => JSX.Element;
  /** `beside`: the sidebar is in view. */
  trailing: (beside: () => boolean) => JSX.Element;
  view: () => JSX.Element;
}

export interface Surround {
  /** The other places of the app, under New chat and Search. `onChosen`: one was pressed, also the open one. */
  places: (onChosen: () => void) => JSX.Element;
  /** Between the list and the account. */
  foot: () => JSX.Element;
  /** What shows in place of the open chat. Keep each page one object: a new one is mounted anew. */
  page: () => AppPage | undefined;
  /** A chat was chosen. */
  onChat: () => void;
  /** With one of Chat's parts of them, or as they were left. */
  onSettings: (pane?: ChatPane) => void;
  /** One of the places needs the user. It shows where the sidebar is away, too. */
  attention: () => boolean;
  /** Chat shows its sign-in page. Returns how to say that it is gone. */
  signIn: () => () => void;
  /** The chat page is there, and brings the sidebar. Returns how to say that it is gone. */
  opened: (chat: { settings: (pane: ChatPane) => JSX.Element; /** Who the account is with. */ provider: AccountProvider }) => () => void;
}

/** Absent on the web and on phones, where Chat is the whole app. */
export const Around = context<Surround | undefined>(undefined);
