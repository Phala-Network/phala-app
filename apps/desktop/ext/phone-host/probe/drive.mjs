// Drives the probe app on a phone:
//   node drive.mjs <android|ios> <app> <mock-service binary> <directory for pictures>
// Kills the app, tampers with its files and reinstalls it, as a phone's life does.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { device, until } from "./device.mjs";

const [platform, app, service, shots] = process.argv.slice(2);
mkdirSync(shots, { recursive: true });
/** The service, and what the vendor of its hardware publishes. */
const PORTS = [8790, 8791];
const phone = device(platform, "probe");
const mock = async (path, method = "GET") => (await fetch(`http://127.0.0.1:${PORTS[0]}/mock/${path}`, { method })).text();

let steps = [];
const event = (matches, seconds = 45) => until(() => steps.find(matches), () => `got ${JSON.stringify(steps)}`, seconds);
const step = (name, seconds) => event((found) => found.step === name, seconds);

function launch() {
  steps = [];
  phone.launch();
}

async function test(name, work) {
  console.log(`\n${name}`);
  const started = Date.now();
  await work();
  phone.kill();
  console.log(`ok: ${name} (${Date.now() - started} ms)`);
}

/** Waits until the phone shows its share sheet for this export of the probe. */
async function shareSheet(file) {
  await event((found) => found.step === "sharing" && found.file === file);
  await until(() => phone.sharing(), "no share sheet");
  await sleep(1500);
}

let log;
const server = spawn(service, PORTS.map(String), { stdio: "inherit" });
try {
  await phone.prepare(PORTS);
  log = phone.log((line) => {
    console.log(`  ${line}`);
    const at = line.indexOf("probe {");
    if (at >= 0) steps.push(JSON.parse(line.slice(at + 6)));
  });
  phone.install(app);
  // The log's reader needs a moment before it hears the first line.
  await sleep(platform === "ios" ? 3000 : 0);
  let key;

  await test("a service on other hardware gets nothing", async () => {
    await mock("impostor/true", "POST");
    launch();
    key = await step("key");
    assert.deepEqual([key.before, key.after], ["absent", "ready"]);
    assert.equal((await step("samples")).ok, true);
    const { before, image, stale } = await step("saved");
    assert.deepEqual([before, image, stale], [null, "private words", "conflict with 1"]);
    assert.equal((await step("signIn")).ok, true);
    assert.equal((await step("confirm")).error, "attestation");
    assert.equal((await step("models")).error, "attestation");
    const seen = JSON.parse(await mock("seen"));
    assert.ok(seen.length > 0 && seen.every(([line, credential]) => line === "GET /v1/aci/attestation" && !credential), JSON.stringify(seen));
    await mock("impostor/false", "POST");
  });

  await test("the key survives a restart, and the app is killed in a reply", async () => {
    launch();
    const again = await step("key");
    assert.deepEqual([again.before, again.fingerprint], ["ready", key.fingerprint]);
    assert.equal((await step("saved")).before, "private words 1");
    assert.deepEqual(phone.readable("private words"), [], "a file has readable chats");
    // Android backs up nothing of the app (allowBackup in nsh.json).
    if (platform === "ios") assert.ok(phone.excluded("chats"), "backups have the chats");
    assert.equal((await step("models")).models, 3);
    assert.equal((await step("following")).resumed, false);
    await event((found) => found.step === "event" && found.cursor >= 10);
  });

  await test("the reopened app finds its reply, also after the background", async () => {
    launch();
    assert.equal((await step("following")).resumed, true);
    await step("event");
    phone.background();
    await sleep(3000);
    phone.launch();
    const reply = await step("reply");
    assert.deepEqual([reply.ok, reply.resumed, reply.state, reply.whole], [true, true, "done", true]);
    assert.ok(reply.first > 10, "it starts with a snapshot");
    const stop = await step("stop");
    assert.deepEqual([stop.ok, stop.error, stop.state], [true, "AbortError", "stopped"]);
    const long = await step("long");
    assert.deepEqual([long.ok, long.state, long.whole], [true, "done", true]);
    assert.ok(long.length > 400_000);
    const signedOut = await step("signOut");
    assert.deepEqual([signedOut.state, signedOut.models], ["absent", "refused"]);

    await step("page");
    await phone.see("The second page");
    await sleep(1000);
    phone.back();
    assert.equal((await step("left")).ok, true);

    await step("setUp");
    phone.setUpLock();
    await step("covered");
    // The switcher draws the app in front as it is, so another has to be there.
    phone.background();
    await sleep(2000);
    phone.appSwitcher();
    await sleep(2000);
    phone.screenshot(path.join(shots, "probe-1-app-switcher.png"));
    phone.launch();
    await step("unlocking");
    await sleep(3000);
    phone.screenshot(path.join(shots, "probe-2-unlock.png"));
    await phone.authenticate();
    assert.equal((await step("again")).passed, true);
    await sleep(3000);
    await phone.refuse();
    assert.equal((await step("lock")).refused, false);

    await step("asking");
    await phone.press("Allow");
    const { permission, shown } = await step("notified");
    assert.deepEqual([permission, shown], ["granted", true]);
    phone.notifications();
    await phone.press(/Your reply is ready/);
    assert.equal((await step("pressed")).id, "chat:1");

    assert.equal((await step("badName")).ok, false);

    await shareSheet("closed");
    const [offered, ...others] = phone.exports();
    assert.deepEqual(others, []);
    // Apple's file system may give the name with its characters taken apart.
    assert.ok(offered.normalize("NFC").endsWith("/private 计划.md"), offered);
    await phone.closeShare();
    assert.equal((await step("closed")).ok, true);
    assert.ok(!phone.exports().includes(offered));

    await shareSheet("shared");
    await phone.share();
    assert.equal((await step("shared")).ok, true);
    // iPhone waits for the target. On Android the chosen app may not have read it yet.
    assert.equal(phone.exports().length, platform === "ios" ? 0 : 1);
  });

  await test("the next start has no export, and the log never had one", async () => {
    launch();
    await step("key");
    await until(() => phone.exports().length === 0, "an export is left", 10);
    assert.deepEqual(phone.logged(/private (words|计划)/), []);
  });

  const wrappedKeys = platform === "android" ? await damaged() : undefined;

  await test("a reinstalled app starts without a key", async () => {
    phone.uninstall();
    phone.install(app);
    launch();
    const fresh = await step("key");
    assert.equal(fresh.before, "absent");
    assert.equal((await step("saved")).before, null);
    assert.notEqual(fresh.fingerprint, key.fingerprint);
  });

  if (wrappedKeys) {
    await test("wrapped keys that came without their Keystore key are lost, not replaced", async () => {
      phone.shell(`cat /data/local/tmp/kept.xml > ${wrappedKeys}`);
      launch();
      const foreign = await step("key");
      assert.deepEqual([foreign.before, foreign.after], ["lost", "lost"]);
    });
  }
  console.log("\nall passed");
} catch (error) {
  console.log(phone.crash());
  throw error;
} finally {
  log?.kill();
  server.kill();
}

/** Android keeps the wrapped keys in a file. The iPhone's keychain is out of reach. */
async function damaged() {
  const prefs = `/data/data/${phone.app}/shared_prefs`;
  const name = phone.shell(`ls ${prefs}`).split(/\s+/).find((file) => file.includes("phala-chat"));
  assert.ok(name, "the wrapped keys are in a file of their own");
  const file = `${prefs}/${name}`;
  const stored = phone.shell(`cat ${file}`);
  // Never readable outside the app, and never the key itself.
  assert.ok(!stored.includes("mock-token"));
  phone.shell(`cp -p ${file} /data/local/tmp/kept.xml`);
  const entry = /(<string name="account-key[^>]*>)([^<]+)/;
  assert.match(stored, entry);
  for (const [damage, change] of [
    ["a byte", (value) => value.slice(0, 40) + (value[40] === "A" ? "B" : "A") + value.slice(41)],
    ["the encoding", (value) => `!${value}`],
  ]) {
    await test(`a key with ${damage} changed is lost, and stays as it is`, async () => {
      const changed = stored.replace(entry, (_, tag, value) => tag + change(value));
      execFileSync("adb", ["shell", `cat > ${file}`], { input: changed });
      launch();
      const broken = await step("key");
      await step("done");
      assert.deepEqual([broken.before, broken.after], ["lost", "lost"]);
      phone.kill();
      assert.equal(phone.shell(`cat ${file}`), changed);
    });
  }
  return file;
}
