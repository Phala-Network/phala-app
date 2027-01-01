import { signal, Storage } from "nsh";
import { expect, test } from "nsh/test";
import { createPush } from "./push";

const turn = () => new Promise((resolve) => setTimeout(resolve, 5));

async function setup({ broken = false } = {}) {
  await Storage.clear();
  const [offered, on] = [signal<{ web?: { key: string } } | undefined>(undefined), signal(true)];
  const calls: string[] = [];
  const names = new Set<string>();
  const create = () => createPush({
    offered, on,
    device: {
      address: async (key, words) => { if (broken) throw new Error("No push service."); calls.push(`address ${key} ${words}`); return "https://push.example/1"; },
      end: async () => { calls.push("end"); },
    },
    transport: {
      keepPush: async (device, address) => { names.add(device); calls.push(`keep ${address}`); },
      forgetPush: async (device) => { names.add(device); calls.push("forget"); },
    },
  });
  return { push: create(), create, offered, on, calls, names, offer: async () => { offered.set({ web: { key: "key" } }); await turn(); } };
}

test("the service gets the address of a device whose user wants notices, and loses it when they do not", async () => {
  const { push, create, on, calls, names, offer } = await setup();
  await turn();
  expect([calls, push.active(), push.offered()]).toEqual([[], false, false]);
  await offer();
  expect([calls, push.active(), push.offered()]).toEqual([["address key Your reply is ready", "keep https://push.example/1"], true, true]);
  // At the next start it is said again, under the same name.
  calls.length = 0;
  create();
  await turn();
  expect([calls.length, names.size]).toEqual([2, 1]);
  calls.length = 0;
  on.set(false);
  await turn();
  expect([calls.slice(0, 2), push.active(), names.size]).toEqual([["end", "forget"], false, 1]);
});

test("who signs out is told of nothing any more", async () => {
  const { push, calls, offer } = await setup();
  await offer();
  calls.length = 0;
  push.leave();
  await turn();
  expect([calls, push.active()]).toEqual([["end", "forget"], false]);
});

test("without a push service, or an offer of ours, nothing changes", async () => {
  const broken = await setup({ broken: true });
  await broken.offer();
  expect([broken.calls, broken.push.active()]).toEqual([[], false]);
  const { calls } = await setup();
  await turn();
  expect(calls).toEqual([]);
});
