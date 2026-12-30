// The user's shared links as signals, and what has to be said about them before chats go.
import { signal } from "nsh";
import type { Bytes } from "../service/bytes";
import type { SharedLink, Shares } from "../service/shares";
import type { Features } from "../engine/types";
import { t } from "../i18n";
import { linkOf } from "./link";

/** How long a question waits for the newest list. */
const PATIENCE = 2000;

export type SharedLinks = ReturnType<typeof createSharedLinks>;

export function createSharedLinks(shares: Shares | undefined, offer: () => Features["shares"]) {
  const known = signal<readonly SharedLink[] | undefined>(undefined);
  const refresh = async () => {
    if (shares && offer()) known.set(await shares.list());
  };
  /** Those that somebody could open now. */
  const active = () => (known() ?? []).filter(({ expiresAt, removed }) => !removed && expiresAt > Date.now());
  return {
    /** Nothing where the service does not have it. */
    offer: () => shares && offer(),
    /** Nothing until they were read once. */
    known, refresh, active,
    /** Another device may have made one meanwhile. Without a connection the last list has to do. */
    fresh: () => Promise.race([refresh().catch(() => {}), new Promise<void>((resolve) => setTimeout(resolve, PATIENCE))]),
    link: ({ secret }: SharedLink) => secret && linkOf(offer()!.page, secret),
    async create(chat: string, copy: Bytes, expiresAt: number): Promise<string> {
      const secret = await shares!.create(chat, copy, expiresAt);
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
    /** What to add to a question about these chats, or about all. */
    warning(chats?: readonly string[]) {
      const links = active().filter(({ chat }) => !chats || chats.includes(chat));
      return links.length ? t("share.ends", { count: links.length }) : undefined;
    },
  };
}
