// What the built web app accepts as the signed list of releases. After build.mjs:
// node --test chat-web/release-list.test.mjs
import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";
import { readReleaseList } from "../src/nsh/chat/service/web/verifier.js";
import { signedList } from "../tests/chat/signed-list.mjs";

const hex = (bytes) => "0a".repeat(bytes);
const release = (name) => ({
  schema: "sealed-service-measurements/v1", release: name, app: { compose_hash: hex(32), app_id: hex(20) }, kms: { ca_public_key: "0a" },
  os: { image: "os", image_hash: hex(32), mrtd: hex(48), rtmr0: hex(48), rtmr1: hex(48), rtmr2: hex(48), vcpus: 1, memory_bytes: 1 },
});
const gateway = (name) => ({ ...release(name), schema: "gateway-measurements/v2", tls: { "gateway.example": hex(32) } });
const naming = (...names) => Object.fromEntries(names.map((name) => [`chat-${name}.json`, release(name)]));

/** A device. With `writes` it stops after so many. */
function device(kept = new Map(), writes = Infinity) {
  const values = new Map(kept);
  const written = () => { if (writes-- <= 0) throw new Error("stopped"); };
  return {
    values, goOn: () => { writes = Infinity; },
    getItem: async (key) => values.get(key) ?? null,
    setItem: async (key, value) => { written(); values.set(key, value); },
    removeItem: async (key) => { written(); values.delete(key); },
    keys: async () => [...values.keys()],
  };
}
function host() {
  const signed = signedList();
  const root = JSON.parse(signed.root(1));
  let up = true;
  let broken;
  mock.method(globalThis, "fetch", async (url) => {
    if (!up) throw new TypeError("no network");
    if (broken) return new Response("", { status: broken });
    const file = signed.files.get(String(url).replace("https://list.example/", ""));
    return new Response(file ?? "", { status: file === undefined ? 404 : 200 });
  });
  const list = (on) => readReleaseList({ url: "https://list.example", root }, on);
  /** The names of the accepted versions, or "refused". */
  const read = (on) => list(on).then(({ service }) => service.map(({ release }) => release).join(), () => "refused");
  return { ...signed, list, read, down: () => { up = false; }, answer: (status) => { broken = status; } };
}
mock.method(console, "warn", () => {});
afterEach(() => { mock.timers.reset(); });

test("a list says which versions of the service and the gateway are accepted", async () => {
  const { publish, list } = host();
  publish(1, { ...naming("a", "b"), "gateway-g.json": gateway("g"), "later-kind.json": {} });
  const { service, gateway: gateways, expires } = await list(device());
  assert.deepEqual([service, gateways], [[release("a"), release("b")], [gateway("g")]]);
  // What CI signs expires first.
  assert.ok(Math.abs(expires - Date.now() - 3 * 86_400_000) < 5000);
});

test("an older list is never accepted again, not after a stop at any write either", async () => {
  const { publish, read } = host();
  const on = device();
  publish(1, naming("old"));
  assert.equal(await read(on), "old");
  publish(2, naming("new"));
  assert.equal(await read(on), "new");
  const seen = new Map(on.values);
  publish(1, naming("old"), { newest: 7 });
  for (let tries = 0; tries < 3; tries++) assert.notEqual(await read(on), "old");
  for (let writes = 0; writes < 8; writes++) {
    const stopped = device(seen, writes);
    await read(stopped);
    stopped.goOn();
    for (let tries = 0; tries < 2; tries++) assert.notEqual(await read(stopped), "old", `stopped after ${writes} writes`);
  }
});

test("an update that was stopped at any write comes through later", async () => {
  const { publish, read } = host();
  const on = device();
  publish(1, naming("old"));
  await read(on);
  publish(2, naming("new"));
  for (let writes = 0; writes < 8; writes++) {
    const stopped = device(on.values, writes);
    await read(stopped);
    stopped.goOn();
    await read(stopped);
    assert.equal(await read(stopped), "new", `stopped after ${writes} writes`);
  }
});

test("a first reading that was stopped at any write does not make the next one fail", async () => {
  const { publish, read } = host();
  publish(1, naming("a"));
  for (let writes = 0; writes < 8; writes++) {
    const stopped = device(undefined, writes);
    await read(stopped);
    stopped.goOn();
    assert.equal(await read(stopped), "a", `stopped after ${writes} writes`);
  }
});

test("what is damaged of the kept list is read again, at the latest with the second try", async () => {
  const { publish, read } = host();
  const on = device();
  publish(1, naming("a"));
  await read(on);
  for (const key of await on.keys()) {
    const damaged = device(on.values);
    damaged.values.set(key, "{");
    if (await read(damaged) === "refused") assert.equal(await read(damaged), "a", key);
  }
});

test("a host cannot hold back a list whose newer version it has shown", async () => {
  const { publish, read, files } = host();
  const on = device();
  publish(1, naming("withdrawn"));
  await read(on);
  publish(2, naming("new"));
  files.delete("metadata/2.snapshot.json");
  for (let tries = 0; tries < 3; tries++) assert.equal(await read(on), "refused");
});

test("the last list holds while its host is down, until it expires", async () => {
  const { publish, list, read, down } = host();
  const on = device();
  publish(1, naming("a"));
  await read(on);
  down();
  assert.equal(await read(on), "a");
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 4 * 86_400_000 });
  assert.equal(await read(on), "refused");
  // As without a network, and not as a list that was tampered with.
  await assert.rejects(list(on), TypeError);
});

test("a host that is out of order is not taken for one without a list", async () => {
  const { list, answer } = host();
  for (const status of [500, 503, 429]) {
    answer(status);
    await assert.rejects(list(device()), TypeError, String(status));
  }
  for (const status of [404, 403]) {
    answer(status);
    await assert.rejects(list(device()), (error) => !(error instanceof TypeError), String(status));
  }
});

test("a list that nobody signs again expires, though the host goes on", async () => {
  const { publish, read } = host();
  const on = device();
  publish(1, naming("a"));
  await read(on);
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 40 * 86_400_000 });
  assert.equal(await read(on), "refused");
});

test("a new key of CI is taken, also after the old one was stolen", async () => {
  const { publish, read, files, root } = host();
  const on = device();
  publish(1, naming("a"));
  await read(on);
  publish(1, naming("a"), { newest: 1000 });
  await read(on);
  files.set("metadata/2.root.json", root(2, "new ci"));
  publish(2, naming("b"), { newest: 3, by: "new ci" });
  await read(on);
  assert.equal(await read(on), "b");
});

test("a new key of CI does not bring an older list back", async () => {
  const { publish, read, files, root } = host();
  const on = device();
  publish(1, naming("old"));
  await read(on);
  publish(2, naming("new"));
  await read(on);
  files.set("metadata/2.root.json", root(2, "new ci"));
  publish(1, naming("old"), { newest: 8, by: "new ci" });
  for (let tries = 0; tries < 3; tries++) assert.notEqual(await read(on), "old");
});

test("one holder alone cannot sign a list", async () => {
  const { publish, read } = host();
  publish(1, naming("a"), { holders: ["one"] });
  assert.equal(await read(device()), "refused");
});

test("one entry of the wrong kind, or that is not understood, makes the list useless", async () => {
  for (const entries of [{ "chat-a.json": gateway("a") }, { "gateway-a.json": release("a") }, { "chat-a.json": { ...release("a"), schema: "later" } }, { "chat-a.json": "{" }]) {
    const { publish, read } = host();
    publish(1, { ...naming("fine"), ...entries });
    assert.equal(await read(device()), "refused", JSON.stringify(entries).slice(0, 80));
  }
});

test("a list may name no version at all", async () => {
  const { publish, read } = host();
  const on = device();
  publish(1, naming("a"));
  await read(on);
  publish(2, {});
  assert.equal(await read(on), "");
});

test("two tabs that read at once do not lose the newer version", async () => {
  const { publish, read } = host();
  const on = device();
  publish(1, naming("old"));
  await read(on);
  publish(2, naming("new"));
  assert.deepEqual(await Promise.all([read(on), read(on), read(on)]), ["new", "new", "new"]);
  assert.equal(on.values.get("accepted version"), "2");
});
