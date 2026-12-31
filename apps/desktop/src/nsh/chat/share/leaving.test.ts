// What is said and done about links when chats leave: into the bin, or with the sign-in.
import { expect, test } from "nsh/test";
import { binConversations, binning } from "../dialogs";
import type { Conversation } from "../engine/types";
import { unsureOfLinks } from "../sign-out";
import type { ChatStore } from "../store";

test("signing out speaks of links that could not be listed only where there may be some", async () => {
  const links = (listed: boolean) => ({ fresh: async () => listed });
  const vault = (sharing?: boolean) => ({ sharing: () => sharing });
  // Without the chats: what the service said, if anything.
  expect(await Promise.all([true, false, undefined].map((sharing) => unsureOfLinks(undefined, vault(sharing))))).toEqual([true, false, false]);
  // With them: unless the list was read, or the service has no links.
  expect(await Promise.all([true, false, undefined].map((sharing) => unsureOfLinks(links(false), vault(sharing))))).toEqual([true, false, true]);
  expect(await unsureOfLinks(links(true), vault(true))).toBe(false);
});

test("a chat goes into the bin once, however often that is asked while the links are read", async () => {
  let listed = (_: boolean) => {};
  const binned: string[] = [];
  const store = {
    links: { fresh: () => new Promise<boolean>((resolve) => { listed = resolve; }), warning: () => undefined, forget: () => {} },
    engine: { bin: async (id: string) => { binned.push(id); return true; } },
  } as unknown as ChatStore;
  const chats = [{ id: "one", title: "One" } as Conversation];
  const first = binConversations(store, chats);
  expect(binning()).toBe(true);
  await binConversations(store, chats);
  expect(binned).toEqual([]);
  listed(true);
  await first;
  expect([binned, binning()]).toEqual([["one"], false]);
});
