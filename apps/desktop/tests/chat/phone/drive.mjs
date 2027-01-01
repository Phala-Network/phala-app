// The phone app with the real chat service, as a person uses it. Phala, the hardware and the
// model are stand-ins on this machine:
//   DATABASE_URL=postgres://... node drive.mjs <android|ios> <app> <chat-stand-in> <directory for pictures>
// KEPT=1 also wants a sign-in to go on after the app was killed during it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { device, until } from "../../../ext/phone-host/probe/device.mjs";

const PORT = 8790;
const [platform, app, standIn, shots] = process.argv.slice(2);
mkdirSync(shots, { recursive: true });
const phone = device(platform, "test"), { find, see, press, hold } = phone;
const scratch = mkdtempSync(path.join(tmpdir(), "real-")), settings = path.join(scratch, "settings.json");
const phala = async (what, method = "GET") => (await fetch(`http://127.0.0.1:${PORT}/mock/${what}`, { method })).json();

let picture = 0;
const shot = async (name) => { await sleep(1500); phone.screenshot(path.join(shots, `${String(++picture).padStart(2, "0")}-${name}.png`)); };
const last = (label) => phone.nodes().filter((node) => node.width > 0 && node.height > 0 && node.label === label).at(-1);
/** Presses the text field of this name: Android adds the example text to the name, and a visible label of the same name comes before it. */
async function pressField(name) {
  const of = () => phone.nodes().filter(({ label, width, height }) => width > 0 && height > 0 && (label === name || label.startsWith(`${name}, `))).at(-1);
  const { x, y, width, height } = await until(of, `no field ${name}`, 30);
  phone.tapAt(x + width / 2, y + height / 2);
  await sleep(400);
}
const reopen = async () => { phone.kill(); phone.launch(); };

const failures = [];
async function step(name, work) {
  // Each needs the one before.
  if (failures.length) return console.log(`STEP not run: ${name}`);
  const started = Date.now();
  try {
    await work();
    phone.assertHealthy();
    console.log(`STEP ok: ${name} (${Math.round((Date.now() - started) / 1000)} s)`);
  } catch (error) {
    failures.push(name);
    console.log(`STEP failed: ${name}: ${String(error.stack).slice(0, 2500)}`);
    await shot(`failed-${name.replaceAll(/\W+/g, "-")}`).catch(() => {});
  }
}

/** Presses the button, and waits for the provider's page to be asked for. */
async function toPage() {
  const { signIns } = await phala("state");
  await press("Continue with Phala");
  const opened = (seconds) => until(async () => { const now = await phala("state"); return now.signIns > signIns && now.opened; }, "the page was not opened", seconds);
  // With the window for signing in, an iPhone asks first.
  if (process.env.WINDOW && platform === "ios") {
    await sleep(2000);
    await shot("page-asked");
    console.log(`  the iPhone asked, and was told: ${await phone.allowSignIn()}`);
  }
  await opened(60);
  await shot("page");
}

/** Back in the app, which a person does here where the app does not do it by itself. */
async function backInApp(label, seconds = 60) {
  const own = await until(() => find(label), "", 8).catch(() => undefined);
  console.log(`  back in the app: ${own ? "by itself" : "opened again by hand"}`);
  const started = Date.now();
  if (!own) phone.launch();
  await see(label, seconds);
  console.log(`  back in the app: signed in after ${((Date.now() - started) / 1000).toFixed(1)} s`);
}

/** What is only looked at, and fails nothing. */
async function look(name, work) {
  if (failures.length) return;
  try {
    await work();
    phone.assertHealthy();
    console.log(`LOOK done: ${name}`);
  } catch (error) {
    console.log(`LOOK failed: ${name}: ${String(error.stack).slice(0, 1200)}`);
    await shot(`look-${name.replaceAll(/\W+/g, "-")}`).catch(() => {});
  }
  await reopen();
  await see(/^Encrypted\. About this conversation/, 90);
}
/** Where these are, and where the keyboard begins. */
function places(name, labels) {
  const [{ width, height }] = phone.nodes(), top = phone.keyboardTop();
  console.log(`LOOK ${name}: screen ${Math.round(width)}x${Math.round(height)}, keyboard from ${top ?? "none"}; ${labels.map((label) => {
    const node = last(label);
    return `${label} ${node ? `${Math.round(node.y)}..${Math.round(node.y + node.height)}` : "not there"}`;
  }).join(", ")}`);
}

const children = [];
/** Starts a stand-in, and waits until it says so. */
async function start(command, args, word) {
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  let ready = false;
  child.stdout.setEncoding("utf8").on("data", (text) => { process.stdout.write(text); ready ||= text.includes(word); });
  await until(() => { assert.equal(child.exitCode, null, `${command} ended`); return ready; }, `${command} is not ready`, 60);
}

try {
  await start(path.resolve(standIn), [settings, "http://localhost:8123"], "ready");
  await start(process.execPath, [path.join(import.meta.dirname, "phala.mjs"), String(PORT), settings], "ready");
  const { service, hardware } = JSON.parse(readFileSync(settings, "utf8"));
  await phone.prepare([PORT, ...[...service.addresses, hardware.pccs].map((address) => Number(new URL(address).port))]);
  if (platform === "android") {
    // Chrome's own questions at its first start would lie over the page.
    phone.shell("echo 'chrome --disable-fre --no-default-browser-check --no-first-run' > /data/local/tmp/chrome-command-line; chmod 644 /data/local/tmp/chrome-command-line; am set-debug-app --persistent com.android.chrome; pm grant com.android.chrome android.permission.POST_NOTIFICATIONS || true");
  }
  phone.install(app);

  await step("starts and offers to sign in", async () => {
    phone.launch();
    await see("Continue with Phala", 90);
    await shot("sign-in");
  });
  await step("signs in at the page", async () => {
    await toPage();
    await backInApp("Create recovery code", 90);
    await shot("signed-in");
  });
  await step("opens the encrypted chats", async () => {
    await press("Create recovery code");
    await press("I wrote it down", 60);
    await see(/^Encrypted\. About this conversation/, 90);
    await see(/^Echo|: Echo/, 30).catch(() => console.log("  the model's name is not told"));
    await shot("chats-open");
  });
  // Seen in 2 of 13 runs: the signs of the status bar still dark on the dark page after two seconds.
  if (platform === "android" && !failures.length) for (let time = 1; time <= 4; time++) {
    phone.dark(true);
    await shot(`status-bar-${time}-soon`);
    await sleep(8000);
    await shot(`status-bar-${time}-later`);
    phone.dark(false);
    await sleep(3000);
  }
  if (process.env.LOOKS) {
    // Before anything is typed: a test's typing hides the iPhone's keyboard for good.
    await look("new project with the keyboard", async () => {
      const buttons = ["New project", "Close", "Name", "Cancel", "Create"];
      await press(/^Open sidebar/);
      await press("New project");
      await see("Create");
      await sleep(2500);
      places("new project opened", buttons);
      await shot("project-opened");
      if (!phone.keyboardTop()) await pressField("Name");
      await until(() => phone.keyboardTop(), "no keyboard", 15);
      await sleep(1500);
      places("new project, keyboard up", buttons);
      await shot("project-keyboard");
      // A new iPhone's keyboard starts with a tip in place of its keys.
      if (phone.tapKeys && find("Continue")) { await press("Continue"); await sleep(2000); }
      if (phone.tapKeys) phone.tapKeys("abc"); else phone.type("abc");
      await sleep(1000);
      const { x, y, width, height } = last("Create");
      phone.tapAt(x + width / 2, y + height / 2);
      await sleep(4000);
      console.log(`LOOK new project, one tap on Create: the sheet is ${last("Create") ? "STILL OPEN" : "closed"}`);
      await shot("project-created");
    });
    await look("what is remembered with the keyboard", async () => {
      await press(/^Open sidebar/);
      await press(/^Account: /);
      await press("Settings");
      await see("Custom instructions");
      const { height } = phone.nodes()[0];
      await until(async () => { const row = find("Open: What is remembered"); return row && row.y < height * 0.75 || void await phone.scroll(); }, "the row is not in sight", 90);
      await press("Open: What is remembered");
      await see("Done");
      await sleep(2000);
      places("what is remembered, before the field is tapped", ["What is remembered", "Add", "Done"]);
      await shot("memory-opened");
      await pressField("Add to the list");
      await until(() => phone.keyboardTop(), "no keyboard", 15);
      await sleep(1500);
      places("what is remembered, keyboard up", ["What is remembered", "Add", "Done"]);
      await shot("memory-keyboard");
      if (phone.tapKeys) phone.tapKeys("abc"); else phone.type("abc");
      await press("Add");
      await sleep(2500);
      console.log(`LOOK memory, one tap on Add: the entry is ${phone.nodes().some(({ label }) => /^abc$/i.test(label)) ? "in the list" : "NOT seen"}`);
      await shot("memory-added");
      const dones = () => JSON.stringify(phone.nodes().filter(({ label }) => /^(Done|What is remembered)$/.test(label)).map(({ label, x, y, width, height }) => [label, x, y, width, height].join(" ")));
      console.log(`LOOK memory, before the tap on Done: ${dones()}`);
      const button = last("Done"), tapped = Date.now();
      phone.tapAt(button.x + button.width / 2, button.y + button.height / 2);
      await shot("memory-done-soon");
      for (let time = 0; time < 3; time++) {
        console.log(`LOOK memory, ${((Date.now() - tapped) / 1000).toFixed(1)} s after one tap on Done: ${dones()}`);
        await sleep(2000);
      }
      await shot("memory-done-later");
    });
  }
  await step("sends a message and gets a checked reply", async () => {
    await press({ id: "composer" });
    phone.type("Hello from this phone");
    await press("Send", 30);
    await see(/^You said: Hello from this phone/, 90);
    await see(/^Encrypted\. About this reply/, 90);
    await shot("reply");
  });
  await step("is still signed in after it was killed, and the chat is there", async () => {
    // The title is made and saved after the reply.
    await sleep(5000);
    await reopen();
    await see(/^Encrypted\. About this conversation/, 90);
    await press(/^Open sidebar/);
    await press("A title from the model", 60);
    await see(/^You said: Hello from this phone/, 60);
    await see(/^Encrypted\. About this reply/, 60);
    await shot("after-kill");
  });
  if (process.env.LOOKS) await look("the menu of marked text, and quoting a message", async () => {
    // The chat is open from the step before.
    await hold(/^You said: Hello from this phone/);
    await sleep(1500);
    console.log(`LOOK marked: ${JSON.stringify(phone.nodes().map(({ label }) => label).filter((label) => /^(Copy|Look Up|Translate|Share|Select all|Quote|Search Web|More|.*more.*)/i.test(label)))}`);
    await shot("text-marked");
    if (platform === "ios") {
      await press("Copy");
      await sleep(1500);
      console.log(`LOOK copied: ${JSON.stringify(phone.pasted())}`);
      await hold(/^You said: Hello from this phone/);
      await sleep(1500);
      // Here Quote is in the menu of the marked text, for that text alone.
      await press("Quote");
      await sleep(1500);
      const row = phone.nodes().filter(({ label, width }) => label === "More actions" && width > 0).at(-1);
      console.log(`LOOK quoted: the field has ${JSON.stringify(find({ id: "composer" })?.value)}`);
      await shot("quoted");
      phone.tapAt(row.x + row.width / 2, row.y + row.height / 2);
      await sleep(2000);
      console.log(`LOOK More on a reply: Quote is ${find("Quote") ? "STILL there" : "not there"}, among ${JSON.stringify(phone.nodes().map(({ label }) => label).filter(Boolean).slice(-14))}`);
      await shot("more-on-a-reply");
      return;
    }
    await reopen();
    await see(/^Encrypted\. About this conversation/, 90);
    await press(/^Open sidebar/);
    await press("A title from the model", 60);
    await see(/^You said: Hello from this phone/, 60);
    const more = phone.nodes().filter(({ label, width }) => label === "More actions" && width > 0).at(-1);
    phone.tapAt(more.x + more.width / 2, more.y + more.height / 2);
    await press("Quote");
    await sleep(1500);
    console.log(`LOOK quoted: the message field has ${JSON.stringify(phone.nodes().map(({ value }) => value).filter((value) => /^(>|&gt;)/.test(value)))}`);
    await shot("quoted");
  });
  if (process.env.LOOKS) await look("the system's share menu for a link", async () => {
    await press(/^Open sidebar/);
    await press("A title from the model", 60);
    await see(/^You said: Hello from this phone/, 60);
    await press("Options for A title from the model");
    await press("Share…");
    await see("Share a copy of this chat");
    await shot("share-copy");
    await press("Create link", 30);
    await see("Copy link", 60);
    await shot("share-link-ready");
    const { x, y, width, height } = last("Share…");
    phone.tapAt(x + width / 2, y + height / 2);
    await sleep(3000);
    await shot("share-menu");
    await until(() => phone.sharing(), "the system's share menu is not open", 60);
    console.log("LOOK share: the system's menu is open");
    await phone.closeShare();
    await sleep(2000);
    console.log(`LOOK share: after closing it, "The share menu did not open" is ${find(/^The share menu did not open/) ? "SHOWN" : "not shown"}`);
    await shot("share-menu-closed");
  });
  await step("signs out, and Phala ends the key", async () => {
    await reopen();
    await see(/^Encrypted\. About this conversation/, 90);
    await press(/^Open sidebar/);
    await press(/^Account: /);
    await sleep(1500);
    await press("Sign out");
    await see("Sign out?");
    await shot("sign-out");
    const { x, y, width, height } = last("Sign out");
    phone.tapAt(x + width / 2, y + height / 2);
    await see("Continue with Phala", 60);
    await until(async () => (await phala("state")).live === 0, "the key still works", 30);
    await shot("signed-out");
  });
  const kill = "killed during the sign-in, it goes on when the app is opened again";
  if (process.env.KEPT) await step(kill, async () => {
    await phala("hold/true", "POST");
    await toPage();
    phone.kill();
    await phala("hold/false", "POST");
    const started = Date.now();
    phone.launch();
    await see("Unlock your chats", 90);
    console.log(`  back in the app: signed in after ${((Date.now() - started) / 1000).toFixed(1)} s, with the app's start`);
    await shot("sign-in-kept");
  });
  else console.log(`STEP left out: ${kill}`);
  if (failures.length) console.log(platform === "android" ? phone.shell("logcat -d -s nsh AndroidRuntime | tail -80") : phone.crash());
} finally {
  children.forEach((child) => child.kill());
  rmSync(scratch, { recursive: true, force: true });
}
if (failures.length) throw new Error(`failed: ${failures.join("; ")}`);
console.log("\nall passed");
