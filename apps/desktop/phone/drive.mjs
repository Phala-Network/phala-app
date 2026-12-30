// Uses Chat on a phone as a person does, and takes a picture of each step:
//   node drive.mjs <android|ios> <app> <directory for pictures>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { device, until } from "../ext/phone-host/probe/device.mjs";

const [platform, app, shots] = process.argv.slice(2);
mkdirSync(shots, { recursive: true });
const phone = device(platform, "test");

let picture = 0;
async function shot(name) {
  await sleep(700);
  phone.screenshot(path.join(shots, `${String(++picture).padStart(2, "0")}-${name}.png`));
}
const { find, see, press } = phone;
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
phone.addPhoto(path.resolve(import.meta.dirname, "../src-tauri/icons/icon.png"));
const files = mkdtempSync(path.join(tmpdir(), "phone-"));
copyFileSync(path.resolve(import.meta.dirname, "../ext/pdf-reader/tests/files/chrome-zh.pdf"), path.join(files, "report.pdf"));
mkdirSync(path.join(files, "word"));
writeFileSync(path.join(files, "word/document.xml"), "<w:document><w:body><w:p><w:r><w:t>Notes, 季度报告</w:t></w:r></w:p></w:body></w:document>");
execFileSync("zip", ["-qr", "notes.docx", "word"], { cwd: files });
for (const name of ["report.pdf", "notes.docx"]) phone.addFile(path.join(files, name));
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

await test("a picture is attached from the phone's own picker", async () => {
  await press("Attach");
  await press("Add images");
  await see(phone.photo);
  await shot("photo-picker");
  await press(phone.photo);
  await press(/^(Add|Done|Add \(1\))$/);
  await see(/^Remove /);
  await shot("picture-attached");
});

for (const [name, extent] of [["report.pdf", /^Pages: \d+$/], ["notes.docx", /^\d+ B$/]]) {
  await test(`${name} is attached with its text`, async () => {
    await press("Attach");
    await press("Add files");
    await sleep(2000);
    await shot(`file-picker-${path.parse(name).name}`);
    await phone.chooseFile(name);
    // Without its text the file is refused, and there is no such line.
    await see(extent);
    await shot(`${path.parse(name).name}-attached`);
  });
}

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
