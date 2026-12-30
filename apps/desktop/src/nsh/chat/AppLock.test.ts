import { signal } from "nsh";
import { expect, test } from "nsh/test";
import { createLock } from "./AppLock";
import { lockAfter } from "./preferences";

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

function phone(after: string, passcode = true) {
  lockAfter.set(after);
  const away = signal(false);
  const state = { away, asked: 0, passes: true, covered: false, now: 0 };
  const lock = createLock({
    available: async () => passcode,
    unlock: async () => { state.asked += 1; return state.passes; },
    cover: async (on) => { state.covered = on; },
  }, away, () => state.now);
  const leaveFor = async (minutes: number) => {
    away.set(true);
    await settle();
    state.now += minutes * 60_000;
    away.set(false);
    await settle();
  };
  return { state, lock, leaveFor };
}

test("locked from the start, and again only after the time the user chose", async () => {
  const { state, lock, leaveFor } = phone("5");
  expect(lock.locked()).toBe(true);
  await settle();
  expect([lock.locked(), state.asked, state.covered]).toEqual([false, 1, true]);
  await leaveFor(4);
  expect([lock.locked(), state.asked]).toEqual([false, 1]);
  state.passes = false;
  await leaveFor(5);
  expect([lock.locked(), state.asked]).toEqual([true, 2]);
});

test("asks by itself once, then waits for the button", async () => {
  const { state, lock, leaveFor } = phone("1");
  state.passes = false;
  await settle();
  await leaveFor(0);
  expect([lock.locked(), state.asked]).toEqual([true, 1]);
  state.passes = true;
  await lock.unlock();
  expect(lock.locked()).toBe(false);
});

test("locks while the app is still away, as when it reads aloud", async () => {
  const { state, lock } = phone("1");
  await settle();
  const { setTimeout } = globalThis;
  let minute = () => {};
  globalThis.setTimeout = ((run: () => void, ms: number) => ms === 60_000 ? (minute = run, 1) : setTimeout(run, ms)) as typeof setTimeout;
  state.away.set(true);
  await settle();
  globalThis.setTimeout = setTimeout;
  minute();
  await settle();
  expect([lock.locked(), state.asked]).toEqual([true, 1]);
  state.away.set(false);
  await settle();
  expect([lock.locked(), state.asked]).toEqual([false, 2]);
});

test("a clock that was set back locks", async () => {
  const { state, lock, leaveFor } = phone("60");
  await settle();
  state.passes = false;
  await leaveFor(-10);
  expect(lock.locked()).toBe(true);
});

test("never locks when it is off, and opens when the phone's passcode is gone", async () => {
  const off = phone("off");
  await off.leaveFor(1000);
  expect([off.lock.locked(), off.state.asked, off.state.covered]).toEqual([false, 0, false]);
  const { state, lock } = phone("1", false);
  await settle();
  expect([lock.locked(), state.asked, lockAfter.value()]).toEqual([false, 0, "off"]);
});
