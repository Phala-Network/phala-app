import { expect, test } from "nsh/test";
import { ChatError } from "../engine/types";
import { type ListedReleases, NotVerified, type Releases, type SealedChannel } from "./channel";
import { fixedReleases, listedChannel, listedReleases, refuted } from "./releases";

const HOUR = 60 * 60 * 1000;
const request = { method: "GET", path: "/v1/models" } as const;
const { signal } = new AbortController();

/** A list, a clock, and an instance of the service that runs the release `runs`. */
function setting(...names: string[]) {
  const world = { now: 0, reads: 0, opened: 0, runs: "a", list: [] as string[], expires: 0, fault: undefined as ChatError | undefined };
  const publish = (...listed: string[]) => { world.list = listed; world.expires = world.now + 72 * HOUR; };
  publish(...names);
  const accepted = listedReleases(async (): Promise<ListedReleases> => {
    world.reads++;
    if (world.fault) throw world.fault;
    return { service: world.list.map((release) => ({ release })), gateway: [], expires: world.expires };
  }, () => world.now);
  const open = ({ service }: Releases): SealedChannel => {
    world.opened++;
    const checked = async () => {
      if (!JSON.stringify(service).includes(`"${world.runs}"`)) throw new NotVerified("another release", [{ id: "release", passed: false }]);
    };
    return { confirm: checked, send: async () => { await checked(); return { status: 200, body: new ReadableStream() }; } };
  };
  const channel = listedChannel(accepted, open);
  const send = () => channel.send(request, signal).then(({ status }) => String(status), (error: NotVerified) => `${error.kind} ${error.check ?? ""}`.trim());
  return { world, publish, send };
}

test("the list is read once a day, and the service proves itself again only when it changed", async () => {
  const { world, publish, send } = setting("a");
  expect(await send()).toBe("200");
  expect(await send()).toBe("200");
  expect(world.reads).toBe(1);
  world.now += 25 * HOUR;
  publish("a");
  expect(await send()).toBe("200");
  expect([world.reads, world.opened]).toEqual([2, 1]);
  world.now += 25 * HOUR;
  publish("a", "b");
  expect(await send()).toBe("200");
  expect([world.reads, world.opened]).toEqual([3, 2]);
});

test("a new release is taken as soon as the service runs it", async () => {
  const { world, publish, send } = setting("a");
  await send();
  publish("a", "b");
  world.runs = "b";
  expect(await send()).toBe("200");
  expect(world.reads).toBe(2);
});

test("a release that is not on the newest list is refused", async () => {
  const { world, publish, send } = setting("a");
  await send();
  world.runs = "c";
  expect(await send()).toBe("verification release");
  expect(world.reads).toBe(2);
  // One that was withdrawn, within a day.
  world.runs = "a";
  publish("b");
  world.now += 25 * HOUR;
  expect(await send()).toBe("verification release");
  publish();
  world.now += 25 * HOUR;
  expect(await send()).toBe("verification release");
});

test("the last list holds until it expires, then the reason is told", async () => {
  const { world, publish, send } = setting("a");
  await send();
  world.fault = new ChatError("network", "no list");
  world.now += 71 * HOUR;
  expect(await send()).toBe("200");
  // Not asked for with every request.
  const { reads } = world;
  expect(await send()).toBe("200");
  expect(world.reads).toBe(reads);
  world.now += 2 * HOUR;
  expect(await send()).toBe("network");
  world.fault = new NotVerified("not signed");
  expect(await send()).toBe("verification");
  world.fault = undefined;
  publish("a");
  expect(await send()).toBe("200");
});

test("a receipt is checked again with a newer list, and proves nothing without a listed gateway", async () => {
  let listed = ["a"];
  const accepted = listedReleases(async () => ({ service: [], gateway: listed.map((release) => ({ release })), expires: Infinity }), () => 0);
  const check = async (gateway: Releases["gateway"]) => JSON.stringify(gateway).includes('"b"') ? undefined : "unlisted";
  expect(await refuted(accepted, check)).toBe("unlisted");
  listed = ["a", "b"];
  expect(await refuted(accepted, check)).toBe(undefined);
  expect(await refuted(fixedReleases({ service: [], gateway: [] }), check)).toMatch(/signed list/);
});
