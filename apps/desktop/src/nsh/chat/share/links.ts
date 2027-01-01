// The user's shared links as signals, and what has to be said about them before chats go.
import { signal } from "nsh";
import { notify } from "../../ui/Notifications";
import type { Bytes } from "../service/bytes";
import type { SharedLink, Shares } from "../service/shares";
import { ChatError, type Features } from "../engine/types";
import { countText, sentences, t } from "../i18n";
import { linkOf } from "./link";

/** How long a question waits for the newest list. */
const PATIENCE = 2000;

/** No link stays on in silence: this shows also where the list or the question is closed by now. */
export function tellStillOn(end: () => Promise<void>, text: "share.linkOn" | "share.linksOn" | "share.dismissFailed") {
  notify(t(text), "danger", { label: t("common.tryAgain"), onPress: () => void end().catch(() => tellStillOn(end, text)) });
}

export type SharedLinks = ReturnType<typeof createSharedLinks>;

export function createSharedLinks(shares: Shares | undefined, offer: () => Features["shares"]) {
  const known = signal<readonly SharedLink[] | undefined>(undefined);
  const refresh = async () => {
    if (shares) known.set(await shares.list().catch((error) => {
      // A service without sharing has none.
      if (error instanceof ChatError && error.kind === "notFound") return [];
      throw error;
    }));
  };
  /** Those that somebody could open now. */
  const active = () => (known() ?? []).filter(({ expiresAt, removed }) => !removed && expiresAt > Date.now());
  /** Another device may have made one meanwhile. Tells whether the list is the newest: without a connection the last one has to do. */
  const fresh = () => Promise.race([refresh().then(() => true, () => false), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), PATIENCE))]);
  /** What to add to a question about these chats, or about all. */
  const warning = (chats?: readonly string[]) => {
    const links = active().filter(({ chat }) => !chats || chats.includes(chat));
    return links.length ? countText("share.ends", links.length) : undefined;
  };
  return {
    /** Nothing where the service does not have it. */
    offer: () => shares && offer(),
    /** Nothing until they were read once. */
    known, refresh, active, fresh, warning,
    /** The same with the newest list, for chats that go also without a connection: until there is one, their links go on. */
    async ending(chats?: readonly string[]) {
      const reached = await fresh();
      const ends = warning(chats);
      return ends && (reached ? ends : sentences(ends, t("share.later")));
    },
    /** What to say in place of that while the list was never read, as after a start without a connection: nobody here knows whether there are links. */
    maybe: () => shares && !known() ? t("share.maybe") : undefined,
    link: ({ secret }: SharedLink) => secret && linkOf(offer()!.page, secret),
    async create(chat: string, copy: Bytes, expiresAt: number, readTo: number): Promise<string> {
      const secret = await shares!.create(chat, copy, expiresAt, readTo);
      void refresh().catch(() => {});
      return linkOf(offer()!.page, secret);
    },
    async end(id: string) {
      await shares!.end(id);
      known.update((links) => links?.filter((link) => link.id !== id));
    },
    async endAll() {
      await shares!.endAll();
      known.set([]);
    },
    /** The chats or messages are gone, and with them their links. */
    forget: (chats: ReadonlySet<string>) => known.update((links) => links?.filter(({ chat }) => !chats.has(chat))),
  };
}
