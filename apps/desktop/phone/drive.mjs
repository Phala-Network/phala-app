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
  // A change of the system's appearance takes this long to show.
  await sleep(2000);
  phone.screenshot(path.join(shots, `${String(++picture).padStart(2, "0")}-${name}.png`));
}
const { find, see, press, hold } = phone;
/** A chat of the sample data. */
const CHAT = "Launch announcement";
/** The field for a message. Its label on Android is its name and placeholder, or the text in it. */
const MESSAGE = { id: "composer" };
/** The list is a side menu. */
async function toList() {
  await press(/^Open sidebar/);
  await see("Search chats");
}
/** Presses a setting once it is between the bars of the sheet. A simulator takes seconds for each look at so long a sheet. */
async function pressSetting(label) {
  const { height } = phone.nodes()[0];
  await until(async () => {
    const setting = find(label);
    return setting && setting.y < height * 0.75 || void await phone.scroll();
  }, `no setting ${label} in sight`, 120);
  await press(label);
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
    phone.assertHealthy();
    console.log(`ok: ${name} (${Date.now() - started} ms)`);
  } catch (error) {
    failures.push(name);
    console.log(`failed: ${name}\n${error.stack}`);
    await shot(`failed-${name.replaceAll(/\W+/g, "-")}`).catch(() => {});
  }
}

await phone.prepare();
const files = mkdtempSync(path.join(tmpdir(), "phone-"));
copyFileSync(path.resolve(import.meta.dirname, "../ext/pdf-reader/tests/files/chrome-zh.pdf"), path.join(files, "report.pdf"));
mkdirSync(path.join(files, "word"));
writeFileSync(path.join(files, "word/document.xml"), "<w:document><w:body><w:p><w:r><w:t>Notes, 季度报告</w:t></w:r></w:p></w:body></w:document>");
execFileSync("zip", ["-qr", "notes.docx", "word"], { cwd: files });
for (const name of ["report.pdf", "notes.docx"]) phone.addFile(path.join(files, name));
phone.install(app);

await test("starts with a new chat, light and dark", async () => {
  await see(MESSAGE);
  await shot("new-chat-light");
  phone.dark(true);
  await shot("new-chat-dark");
  phone.dark(false);
});

// Before any test types.
await test("landscape", async () => {
  await toList();
  await press("Why the orders query is slow");
  try {
    phone.landscape(true);
    await until(() => { const [{ width, height }] = phone.nodes(); return width > height; }, "not rotated");
    await see(MESSAGE);
    await shot("landscape");
    if (platform === "ios") {
      // On its side AXe touches other places, so the field gets its touch upright.
      phone.landscape(false);
      await sleep(2000);
      await press(MESSAGE);
      phone.landscape(true);
      await sleep(2000);
    } else await press(MESSAGE);
    await shot("landscape-keyboard");
    const top = await until(() => phone.keyboardTop(), () => `no keyboard in ${JSON.stringify(phone.nodes().filter(({ label }, index) => index === 0 || label.length === 1))}`);
    // Text typed by a test counts as a hardware keyboard on iPhone, which hides this one.
    for (const draft of platform === "ios" ? ["empty"] : ["empty", "filled"]) {
      if (draft === "filled") phone.type("A draft that is much longer than one line of a phone on its side, so the field would grow if there were room for more lines than one, which there is not above this keyboard");
      const send = await see("Send");
      await shot(`landscape-keyboard-${draft}`);
      assert.ok(send.y >= 0 && send.y + send.height <= top, JSON.stringify({ draft, send, top }));
    }
  } finally {
    phone.landscape(false);
  }
});

await test("the keyboard leaves the message in sight, and a reply arrives", async () => {
  await press(MESSAGE);
  const top = await until(() => phone.keyboardTop(), "no keyboard");
  await shot("keyboard");
  const box = await see(MESSAGE);
  assert.ok(box.y + box.height <= top, JSON.stringify({ box, top }));
  phone.type("Hello from this phone");
  await press("Send");
  await until(() => !find("Stop the reply") && find("Copy reply"), "no reply", 90);
  await shot("reply");
});

await test("an unsent message survives closing the app", async () => {
  await press(MESSAGE);
  phone.type("An unsent thought");
  await sleep(2000);
  phone.kill();
  phone.launch();
  await until(() => phone.nodes().some(({ value }) => value === "An unsent thought"), "the draft is gone", 60);
  await shot("draft-kept");
  await press("Send");
  await until(() => !find("Stop the reply") && find("Copy reply"), "no reply", 90);
});

await test("the list is a side menu, and its menu moves a chat to the bin and back", async () => {
  await toList();
  await shot("list-light");
  phone.dark(true);
  await shot("list-dark");
  phone.dark(false);
  await sleep(1000);
  const binned = "The quadratic formula";
  await hold(binned);
  await shot("chat-menu");
  if (platform === "android") {
    // The row is no longer lit.
    phone.back();
    await shot("chat-menu-closed");
    await hold(binned);
  }
  await press("Move to the bin");
  // At once: the offer goes away after a few seconds, which a picture can take.
  await press("Undo");
  await see(binned);
  await hold("Action items from Monday's meeting");
  await press("Move to the bin");
  await see("Undo");
  await shot("undo");
});

await test("what the side menu opens is there once the menu has gone", async () => {
  const row = (label) => async () => { await hold("Tip calculator"); await press(label); };
  for (const [name, open, shown] of [
    ["search", () => press("Search chats"), "Close"],
    ["project", () => press("New project"), "Create"],
    ["project-pressed-twice", () => phone.pressTwice("New project"), "Create"],
    ["move", row("Move to project"), "Cancel"],
    ["share", row(/^Share/), "Share a copy of this chat"],
  ]) {
    phone.kill();
    phone.launch();
    await see("Demo", 60);
    await toList();
    await open();
    await see(shown);
    // iOS ended the app only after the sheet was seen, when the menu had slid out.
    await sleep(3000);
    assert(find(shown), `${name} is gone again`);
    phone.assertHealthy();
    await shot(`from-menu-${name}`);
  }
});

await test("a chat opens from the list, and is exported through the share sheet", async () => {
  await toList();
  await press(CHAT);
  await see(`Options for ${CHAT}`);
  await shot("chat");
  await press(`Options for ${CHAT}`);
  await shot("options");
  await press("Export");
  await until(() => phone.sharing(), "no share sheet");
  await shot("share-sheet");
  // The iPhone's log has the name of the file.
  if (platform === "ios") assert.match(phone.exports().join(), /\/Phala chat \d{4}-\d\d-\d\d\.md$/);
  await phone.closeShare();
  await until(() => phone.exports().length === 0, "the export is left");
});

await test("what a reply made opens over the chat", async () => {
  await toList();
  await press("Tip calculator");
  for (const name of ["A stamp", "Diagram"]) {
    await press(`Open ${name}`);
    await see("Source");
    await sleep(3000);
    assert.equal(find(/^This (cannot be shown|device cannot show)/), undefined);
    await shot(`preview-${name.split(" ").at(-1).toLowerCase()}`);
    await press("Source");
    await shot(`source-${name.split(" ").at(-1).toLowerCase()}`);
    if (platform === "ios") await press("Close");
    else phone.back();
    await until(() => !find("Source"), "the preview stays open");
  }
  // Its page is in the reply above. An iPhone also tells of what is out of sight.
  const { width, height } = phone.nodes()[0];
  await until(async () => {
    const card = find("Open Tip calculator");
    if (card && card.y > height * 0.2 && card.y < height * 0.75) return true;
    phone.drag(width / 2, height * 0.35, height * 0.75);
    await sleep(1000);
  }, "no page in sight", 90);
  await press("Open Tip calculator");
  await see("This page has scripts. They stay off here, so parts of it may not work.");
  await sleep(3000);
  await shot("preview-page");
});

await test("the sheet for protection, and the page of the settings with the system's way back", async () => {
  await press(/^Encrypted\. About this conversation/);
  await shot("protection");
  phone.dark(true);
  await shot("protection-dark");
  phone.dark(false);
  phone.kill();
  phone.launch();
  await see("Demo", 60);
  await toList();
  await press(/^Account: /);
  await shot("account-menu");
  await press("Settings");
  await shot("settings");
  await press("Plan and usage");
  await see("Allowance used");
  if (platform === "ios") assert.equal(find("Open: Billing"), undefined);
  else {
    await pressSetting("Open: Billing");
    await see("Dismiss");
    await shot("settings-notice");
    await until(() => !find("Dismiss"), "the notice stays");
  }
  phone.back();
  await see("General");
  phone.back();
  await until(() => !find("General") && find(MESSAGE), "the settings stay");
  // It would be the system's own screen if that had left the app.
  await see("Demo");
});

await test("a list opens over the settings", async () => {
  await toList();
  await press(/^Account: /);
  await press("Settings");
  await press("Plan and usage");
  await see("Allowance used");
  phone.dark(true);
  await shot("settings-dark");
  phone.dark(false);
  await pressSetting("Change");
  await see(/^(Close|Done)$/);
  await shot("settings-list");
  phone.dark(true);
  await shot("settings-list-dark");
  phone.dark(false);
});

await test("each button of the top bar reacts to a touch", async () => {
  const silent = [];
  for (const [name, button, shown] of [
    ["demo", "Demo", /^Demo with sample replies/],
    ["lock", /About this conversation's encryption$/, "How your chat is protected"],
    ["temporary", "Start a temporary chat", /^This chat is never saved/],
    ["options", `Options for ${CHAT}`, "Export"],
  ]) {
    phone.kill();
    phone.launch();
    await see("Demo", 60);
    if (name === "options") {
      await toList();
      await press(CHAT);
    }
    // The page may still move as the app starts.
    await sleep(1000);
    const { x, y, width, height } = await see(button);
    await press(button);
    await shot(`top-bar-${name}`);
    if (find(shown)) continue;
    await press(button);
    await sleep(2000);
    silent.push({ name, x, y, width, height, second: Boolean(find(shown)) });
  }
  assert.deepEqual(silent, []);
});

await test("a picture is attached from the phone's own picker", async () => {
  await phone.addPhoto(path.resolve(import.meta.dirname, "../src-tauri/icons/icon.png"));
  await press("Add");
  await press("Add images");
  await phone.choosePhoto(() => shot("photo-picker"));
  await see(/^Remove /);
  await shot("picture-attached");
});

if (platform === "ios") {
  await test("a reply is read aloud until it is stopped", async () => {
    await toList();
    // Its reply takes longer to read than the steps below.
    await press("Why the orders query is slow");
    await press("Read aloud");
    await see("Stop reading");
    await sleep(3000);
    await shot("reading-aloud");
    await press("Stop reading");
    await see("Read aloud");
  });
}

await test("a photo from the camera goes into the message", async () => {
  await press("Add");
  // A simulator has no camera, so the app does not offer one.
  if (platform === "ios") return assert.equal(find("Take a photo"), undefined);
  await press("Take a photo");
  await phone.takePhoto();
  await see(/^Remove IMG_/);
  await shot("photo-taken");
});

await test("dictation asks for the microphone, and its text goes into the message", async () => {
  await press("Dictate");
  await see(phone.allow);
  await shot("microphone-asked");
  await press(phone.allow);
  const heard = await see(/^(Stop and turn into text|No microphone was found\.)$/);
  await shot("dictation");
  // The Mac of a simulator may have no microphone.
  if (heard.label.startsWith("No")) return console.log("  this machine has no microphone");
  await sleep(2000);
  await press("Stop and turn into text");
  await until(() => phone.nodes().some(({ value }) => value.includes("This is sample text")), "no text");
  await shot("dictated");
});

for (const [name, extent] of [["report.pdf", /^\d+ pages?$/], ["notes.docx", /^\d+ B$/]]) {
  await test(`${name} is attached with its text`, async () => {
    await press("Add");
    await press("Add files");
    await sleep(2000);
    await shot(`file-picker-${path.parse(name).name}`);
    await phone.chooseFile(name);
    // Without its text the file is refused, and there is no such line.
    await see(extent);
    await shot(`${path.parse(name).name}-attached`);
  });
}

if (platform === "ios") {
  await test("a link and a file come through the share sheet, sealed", async () => {
    // A chat's export, which this app can share to itself like any other file.
    await toList();
    await press(CHAT);
    await press(`Options for ${CHAT}`);
    await press("Export");
    await until(() => phone.sharing(), "no share sheet");
    await phone.shareTo("Phala Test");
    await shot("shared-to-phala");
    assert.deepEqual(phone.sharedSealed(CHAT), { items: 1, readable: 0 });
    await phone.endShare();
    phone.openPage("https://example.com/");
    await phone.sharePage(shot);
    await phone.shareTo("Phala Test");
    await phone.endShare();
    phone.launch();
    await see(/^Remove .*\.md$/, 60);
    await until(() => phone.nodes().some(({ value }) => value.includes("https://example.com/")), "the link did not arrive");
    await shot("shared-arrived");
    assert.deepEqual(phone.sharedSealed(CHAT), { items: 0, readable: 0 });
  });
} else {
  await test("text shared from another app opens the app with it, unsent", async () => {
    phone.kill();
    phone.shareText("Shared from elsewhere");
    await until(() => phone.nodes().some(({ value }) => value.includes("Shared from elsewhere")), "the text did not arrive", 60);
    await shot("shared-text");
  });

  await test("text shared while a message is edited goes to the draft", async () => {
    await toList();
    await press(CHAT);
    await press("Edit message");
    await see("Cancel editing");
    phone.shareText("Shared while editing");
    await until(() => !find("Cancel editing") && phone.nodes().some(({ value }) => value.includes("Shared while editing")), "the text did not arrive");
    await shot("shared-while-editing");
  });

  await test("more files than a message takes, shared from the system's file app", async () => {
    for (let note = 1; note <= 8; note++) {
      writeFileSync(path.join(files, `note-${note}.txt`), `Note ${note}`);
      phone.addFile(path.join(files, `note-${note}.txt`));
    }
    phone.kill();
    await phone.shareFiles("note-8.txt", "Phala Test");
    await see("A message takes up to 8 attachments.", 60);
    await until(() => phone.nodes().filter(({ label }) => label.startsWith("Remove ")).length > 1, "no attachments");
    await shot("shared-files");
    await until(() => phone.shared().length === 0, "the system's copies are left");
  });

  await test("a shared file that a killed run did not read is deleted at the next start", async () => {
    phone.kill();
    phone.leaveShared();
    assert.equal(phone.shared().length, 1);
    phone.launch();
    await until(() => phone.shared().length === 0, "the system's copy is left");
  });
}

// Text typed by a test hides the iPhone's keyboard.
if (platform === "android") await test("a long message in a new chat leaves Send above the keyboard", async () => {
  await press(MESSAGE);
  phone.type("A long message that goes on and on, ".repeat(8));
  const top = await until(() => phone.keyboardTop(), "no keyboard");
  await shot("long-message-keyboard");
  const send = await see("Send");
  assert.ok(send.y + send.height <= top, JSON.stringify({ send, top }));
});

await test("large text", async () => {
  phone.largeText(true);
  await see(MESSAGE);
  await shot("large-text");
  await toList();
  await shot("large-text-list");
});
phone.largeText(false);

await test("the app locks, and shows nothing of the chats until it is opened", async () => {
  phone.setUpLock();
  await toList();
  await press(CHAT);
  await toList();
  await press(/^Account: /);
  await press("Settings");
  await press("Privacy and security");
  await see("App lock");
  await pressSetting("Off");
  await shot("settings-lock");
  await press("After 1 min away");
  await sleep(3000);
  await phone.authenticate();
  await until(() => find("After 1 min away") && !find("Off"), "the lock is not on", 60);
  phone.background();
  // Longer than the lock waits.
  await sleep(65_000);
  phone.launch();
  await sleep(4000);
  await phone.refuse();
  await see("Phala is locked");
  assert.deepEqual(phone.nodes().filter(({ label }) => /^(Settings|Privacy and security|App lock)$/.test(label)), []);
  assert.equal(find(MESSAGE), undefined);
  await shot("locked-over-settings");
  await press("Unlock");
  await sleep(3000);
  await phone.authenticate();
  await see(MESSAGE);
  phone.background();
  await sleep(1500);
  phone.appSwitcher();
  await shot("app-switcher");
  phone.kill();
  phone.launch();
  await sleep(4000);
  await phone.refuse();
  await see("Phala is locked");
  assert.equal(find(MESSAGE), undefined);
  await shot("locked");
  await press("Unlock");
  await sleep(3000);
  await phone.authenticate();
  await see(MESSAGE);
  await toList();
  await press(/^Account: /);
  await press("Settings");
  await press("Privacy and security");
  await see("App lock");
  await pressSetting("After 1 min away");
  await press("Off");
  await until(() => !find("After 1 min away"), "the lock stays on");
});
phone.removeLock();

await test("signs out, and in again", async () => {
  await toList();
  await press(/^Account: /);
  await press("Sign out");
  await see("Sign out?");
  await shot("sign-out");
  await press("Sign out");
  await see("Sign in to chat");
  await shot("sign-in");
  await press("Continue with Phala");
  await shot("sign-in-waiting");
  await see(MESSAGE);
  await shot("signed-in");
});

if (failures.length) {
  console.log(phone.crash());
  throw new Error(`failed: ${failures.join("; ")}`);
}
console.log("\nall passed");
