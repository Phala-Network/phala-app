// Drives the probe app on a connected Android emulator:
//   node drive.mjs <apk> <mock-service binary>
// Kills the app, tampers with its files and reinstalls it, as a phone's life does.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const [apk, service] = process.argv.slice(2);
// NSH writes the hyphens of nsh.json's id as underscores on Android.
const APP = "org.dstack.phala_chat_probe";
const PORT = 8790;
const PREFS = `/data/data/${APP}/shared_prefs`;

const adb = (...args) => execFileSync("adb", args, { encoding: "utf8", timeout: 90_000 });
const shell = (command) => adb("shell", command);
const mock = async (path, method = "GET") => (await fetch(`http://127.0.0.1:${PORT}/mock/${path}`, { method })).text();

let steps = [];
function readLog() {
  const log = spawn("adb", ["logcat", "-T", "1", "-v", "raw", "-s", "nsh"], { stdio: ["ignore", "pipe", "inherit"] });
  let rest = "";
  log.stdout.setEncoding("utf8").on("data", (text) => {
    const lines = (rest + text).split("\n");
    rest = lines.pop();
    for (const line of lines) {
      console.log(`  ${line}`);
      const at = line.indexOf("probe {");
      if (at >= 0) steps.push(JSON.parse(line.slice(at + 6)));
    }
  });
  return log;
}

async function until(matches, seconds = 45) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(100)) {
    const found = steps.find(matches);
    if (found) return found;
  }
  throw new Error(`timed out; got ${JSON.stringify(steps)}`);
}
const step = (name, seconds) => until((found) => found.step === name, seconds);

function launch() {
  steps = [];
  shell(`monkey -p ${APP} -c android.intent.category.LAUNCHER 1 > /dev/null 2>&1`);
}
const kill = () => shell(`am force-stop ${APP}`);

async function test(name, work) {
  console.log(`\n${name}`);
  const started = Date.now();
  await work();
  kill();
  console.log(`ok: ${name} (${Date.now() - started} ms)`);
}

let log;
const server = spawn(service, [`127.0.0.1:${PORT}`], { stdio: "inherit" });
try {
  // Restarts adb on the device, which ends whatever used it.
  adb("root");
  adb("wait-for-device");
  log = readLog();
  adb("reverse", `tcp:${PORT}`, `tcp:${PORT}`);
  adb("install", "-r", apk);
  let key;

  await test("a service on other hardware gets nothing", async () => {
    await mock("fault/hardware", "POST");
    launch();
    key = await step("key");
    assert.deepEqual([key.before, key.after], ["absent", "ready"]);
    assert.equal((await step("samples")).ok, true);
    assert.equal((await step("signIn")).ok, true);
    assert.equal((await step("confirm")).error, "attestation");
    assert.equal((await step("models")).error, "attestation");
    const seen = JSON.parse(await mock("seen"));
    assert.ok(seen.length > 0 && seen.every(([line, credential]) => line === "GET /v1/aci/attestation" && !credential), JSON.stringify(seen));
    await mock("fault/none", "POST");
  });

  await test("the key survives a restart, and the app is killed in a reply", async () => {
    launch();
    const again = await step("key");
    assert.deepEqual([again.before, again.fingerprint], ["ready", key.fingerprint]);
    assert.equal((await step("models")).models, 3);
    assert.equal((await step("following")).resumed, false);
    await until((found) => found.step === "event" && found.cursor >= 10);
  });

  await test("the reopened app finds its reply, also after the background", async () => {
    launch();
    assert.equal((await step("following")).resumed, true);
    await step("event");
    shell("input keyevent KEYCODE_HOME");
    await sleep(3000);
    shell(`monkey -p ${APP} -c android.intent.category.LAUNCHER 1 > /dev/null 2>&1`);
    const reply = await step("reply");
    assert.deepEqual([reply.ok, reply.resumed, reply.state, reply.whole], [true, true, "done", true]);
    assert.ok(reply.first > 10, "it starts with a snapshot");
    const stop = await step("stop");
    assert.deepEqual([stop.ok, stop.error, stop.state], [true, "AbortError", "stopped"]);
    const long = await step("long");
    assert.deepEqual([long.ok, long.state, long.whole], [true, "done", true]);
    assert.ok(long.length > 400_000);
    await step("done");
  });

  const file = shell(`ls ${PREFS}`).split(/\s+/).find((name) => name.includes("phala-chat"));
  assert.ok(file, "the wrapped keys are in a file of their own");
  const stored = shell(`cat ${PREFS}/${file}`);
  // Never readable outside the app, and never the key itself.
  assert.ok(!stored.includes("mock-token"));

  shell(`cp -p ${PREFS}/${file} /data/local/tmp/kept.xml`);
  const entry = /(<string name="account-key[^>]*>)([^<]+)/;
  assert.match(stored, entry);
  for (const [damage, change] of [
    ["a byte", (value) => value.slice(0, 40) + (value[40] === "A" ? "B" : "A") + value.slice(41)],
    ["the encoding", (value) => `!${value}`],
  ]) {
    await test(`a key with ${damage} changed is lost, and stays as it is`, async () => {
      const changed = stored.replace(entry, (_, name, value) => name + change(value));
      execFileSync("adb", ["shell", `cat > ${PREFS}/${file}`], { input: changed });
      launch();
      const broken = await step("key");
      await step("done");
      assert.deepEqual([broken.before, broken.after], ["lost", "lost"]);
      kill();
      assert.equal(shell(`cat ${PREFS}/${file}`), changed);
    });
  }

  await test("a reinstalled app starts without a key", async () => {
    adb("uninstall", APP);
    adb("install", apk);
    launch();
    const fresh = await step("key");
    assert.equal(fresh.before, "absent");
    assert.notEqual(fresh.fingerprint, key.fingerprint);
  });

  await test("wrapped keys that came without their Keystore key are lost, not replaced", async () => {
    shell(`cat /data/local/tmp/kept.xml > ${PREFS}/${file}`);
    launch();
    const foreign = await step("key");
    assert.deepEqual([foreign.before, foreign.after], ["lost", "lost"]);
  });
  console.log("\nall passed");
} catch (error) {
  console.log(adb("logcat", "-d", "-b", "crash,main", "-t", "150", "*:W"));
  throw error;
} finally {
  log?.kill();
  server.kill();
}
