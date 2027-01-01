// What is said and done when chats leave: about links, into the bin or with the sign-in, and about files on the computer.
import { expect, test } from "nsh/test";
import { binConversations, binning, computerKeeps } from "../dialogs";
import type { Conversation, Message } from "../engine/types";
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
    selected: () => ({ id: "another" }),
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

test("who deletes something for good is told of files on the computer only where it may have some from there", () => {
  const store = (on: boolean, computer?: object) => ({ features: () => on ? { computer: { maxFileBytes: 1 } } : {}, computer: () => computer }) as unknown as ChatStore;
  const asked = { role: "user", parts: [{ type: "file" }] } as unknown as Message;
  const step = { role: "assistant", parts: [{ type: "tool" }] } as unknown as Message;
  const chat = (messages: readonly Message[], more?: Partial<Conversation>) => [{ messages, ...more } as Conversation];
  const used = chat([asked, step]);
  const says = (...args: Parameters<typeof computerKeeps>) => Boolean(computerKeeps(...args));
  // Not where the service has none, or this person none.
  expect([says(store(true, {}), used), says(store(false, {}), used), says(store(true), used)]).toEqual([true, false, false]);
  const there = store(true, {});
  expect([says(there, chat([asked])), says(there, chat([step])), says(there, chat([asked], { computer: true })), says(there, used, [step])]).toEqual([false, false, true, false]);
  // Its messages were not read yet, so there may be some.
  expect(says(there, chat([], { body: "absent" }))).toBe(true);
});
