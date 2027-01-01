import { mount, signal, Storage } from "nsh";
import { expect, test } from "nsh/test";
import type { Conversation, Message } from "./engine/types";
import { CODE_OFFERED, createCodeOffer, isDue } from "./RecoveryCode";
import type { VaultStore } from "./vault-store";

test("the code is offered after the first answer, and once more when the chats are a week old, also to somebody who only reads", () => {
  const chats = { id: "a", createdOn: "2026-12-01" };
  const day = (number: number) => Date.parse("2026-12-01") + number * 86_400_000;
  expect(isDue(null, chats, day(0), false)).toBe(false);
  expect(isDue(null, chats, day(0), true)).toBe(true);
  expect(isDue(null, chats, day(8), false)).toBe(true);
  expect(isDue(`a ${day(0)}`, chats, day(6), true)).toBe(false);
  expect(isDue(`a ${day(0)}`, chats, day(8), false)).toBe(true);
  expect(isDue(`a ${day(8)}`, chats, day(30), true)).toBe(false);
  // Other chats, on the same device.
  expect(isDue(`b ${day(8)}`, chats, day(1), false)).toBe(false);
  expect(isDue(`b ${day(8)}`, chats, day(1), true)).toBe(true);
});

test("after a cancelled passkey the code is still offered, until it is put off, and on a new page after the next answer", async () => {
  await Storage.removeItem(CODE_OFFERED);
  const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
  let asked = 0;
  const vault = {
    state: () => ({ state: "open", codeMissing: true, vaults: [{ id: "a", current: true, createdOn: new Date().toISOString().slice(0, 10) }] }),
    offerCode: async () => { asked++; },
  } as Partial<Record<keyof VaultStore, unknown>> as VaultStore;
  const page = async () => {
    const messages = signal<Message[]>([]);
    let offer!: ReturnType<typeof createCodeOffer>;
    const leave = mount(() => {
      offer = createCodeOffer(vault, { messages, selected: () => ({}) as Conversation }, () => {});
      return null;
    });
    await settled();
    const answer = () => { for (const status of ["streaming", "done"]) messages.set([{ id: "b", role: "assistant", status } as Message]); };
    return { offer, answer, leave };
  };
  const first = await page();
  expect(first.offer.due()).toBe(false);
  first.answer();
  first.offer.show();
  await settled();
  expect([asked, first.offer.due()]).toEqual([1, true]);
  first.leave();

  const second = await page();
  expect(second.offer.due()).toBe(false);
  second.answer();
  expect(second.offer.due()).toBe(true);
  second.offer.later();
  expect(second.offer.due()).toBe(false);
  await settled();
  second.leave();

  const third = await page();
  third.answer();
  expect(third.offer.due()).toBe(false);
  third.leave();
});
