// Uses Chat on a phone as a person does, and takes a picture of each step:
//   node drive.mjs <android|ios> <app> <directory for pictures>
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { device, until } from "../ext/phone-host/probe/device.mjs";

const [platform, app, shots] = process.argv.slice(2);
mkdirSync(shots, { recursive: true });
const phone = device(platform, "org.dstack.phala-chat-test");

let picture = 0;
async function shot(name) {
  await sleep(700);
  phone.screenshot(path.join(shots, `${String(++picture).padStart(2, "0")}-${name}.png`));
}
const visible = ({ width, height }) => width > 0 && height > 0;
const find = (label) => phone.nodes().filter(visible).find((node) => typeof label === "string" ? node.label === label : label.test(node.label));
const see = (label, seconds) => until(() => find(label),
  () => `${label} in ${JSON.stringify(phone.nodes().map((node) => node.label).filter(Boolean))}`, seconds);
async function press(label) {
  const { x, y, width, height } = await see(label);
  phone.tapAt(x + width / 2, y + height / 2);
  await sleep(400);
}
const failures = [];
/** One failure does not hide the others: the app starts again for the next test. */
async function test(name, work) {
  const started = Date.now();
  try {
    phone.kill();
    phone.launch();
    await see("Demo", 60);
    await work();
    console.log(`ok: ${name} (${Date.now() - started} ms)`);
  } catch (error) {
    failures.push(name);
    console.log(`failed: ${name}\n${error.stack}`);
    await shot(`failed-${name.replaceAll(/\W+/g, "-")}`).catch(() => {});
  }
}

phone.prepare();
phone.install(app);

await test("starts with a new chat, light and dark", async () => {
  await see("Message");
  await shot("new-chat-light");
  phone.dark(true);
  await shot("new-chat-dark");
  phone.dark(false);
});

await test("the keyboard leaves the message in sight, and a reply arrives", async () => {
  const rest = await see("Message");
  await press("Message");
  const top = await until(() => phone.keyboardTop(), "no keyboard");
  await shot("keyboard");
  const lifted = await see("Message");
  assert.ok(lifted.y < rest.y && lifted.y + lifted.height <= top, JSON.stringify({ rest, lifted, top }));
  phone.type("Hello from this phone");
  await press("Send");
  await until(() => !find("Stop the reply") && find("Copy reply"), "no reply", 90);
  await shot("reply");
});

await test("a chat is exported through the share sheet", async () => {
  await press(/^Conversations/);
  await shot("conversations");
  await press(/^Options for /);
  await press("Export");
  await until(() => phone.sharing(), "no share sheet");
  await shot("share-sheet");
  await phone.closeShare();
  await until(() => phone.exports().length === 0, "the export is left");
});

await test("large text", async () => {
  phone.largeText(true);
  await see("Message");
  await shot("large-text");
  await press(/^Conversations/);
  await shot("large-text-conversations");
});
phone.largeText(false);

await test("landscape", async () => {
  phone.landscape(true);
  await until(() => { const [{ width, height }] = phone.nodes(); return width > height; }, "not rotated");
  await see("Message");
  await shot("landscape");
  await press("Message");
  await until(() => phone.keyboardTop(), "no keyboard");
  await shot("landscape-keyboard");
});
phone.landscape(false);

await test("signs out, and in again", async () => {
  await press("Demo");
  await press("Signed out");
  await see("Sign in to chat");
  await shot("sign-in");
  await press("Continue with Phala");
  await shot("sign-in-waiting");
  await see("Message");
  await shot("signed-in");
});

if (failures.length) {
  console.log(phone.crash());
  throw new Error(`failed: ${failures.join("; ")}`);
}
console.log("\nall passed");
