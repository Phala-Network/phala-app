// What is said and done about links when chats leave: into the bin, or with the sign-in.
import { expect, test } from "nsh/test";
import { binConversations, binning } from "../dialogs";
import type { Conversation } from "../engine/types";
import { unsureOfLinks } from "../sign-out";
import type { Shares } from "../service/shares";
import type { ChatStore } from "../store";
import { createSharedLinks } from "./links";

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
  let listed = () => {};
  const binned: string[] = [];
  const store = {
    links: { ending: () => new Promise<undefined>((resolve) => { listed = () => resolve(undefined); }), maybe: () => undefined, forget: () => {} },
    engine: { bin: async (id: string) => { binned.push(id); return true; } },
  } as unknown as ChatStore;
  const chats = [{ id: "one", title: "One" } as Conversation];
  const first = binConversations(store, chats);
  expect(binning()).toBe(true);
  await binConversations(store, chats);
  expect(binned).toEqual([]);
  listed();
  await first;
  expect([binned, binning()]).toEqual([["one"], false]);
});

test("who deletes a chat without a connection is told that its link goes on until there is one", async () => {
  let up = true;
  const list = async () => {
    if (!up) throw new Error("No connection.");
    return [{ id: "link", chat: "one", expiresAt: Date.now() + 60_000 }];
  };
  const links = createSharedLinks({ list } as unknown as Shares, () => undefined);
  const said = [await links.ending(["one"])];
  expect(links.maybe()).toBe(undefined);
  up = false;
  said.push(await links.ending(["one"]), await links.ending(["two"]));
  expect(said.map((text) => text && text.includes("keep working"))).toEqual([false, true, undefined]);
  // Started without a connection, nobody knows of any.
  const unread = createSharedLinks({ list } as unknown as Shares, () => undefined);
  expect([await unread.ending(["one"]), unread.maybe()?.startsWith("If there are shared links")]).toEqual([undefined, true]);
});
