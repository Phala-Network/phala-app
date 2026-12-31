// What differs between the platforms, headless. The system menus of phones need a phone.
import { type App, expect, open, test } from "nsh/test";

const ENTRY = "../demo/Bare.tsx";
const TITLE = "Launch announcement";

async function start(platform: "ios" | "android" | "windows"): Promise<App> {
  const app = await open(ENTRY, { platform, ...(platform === "windows" ? { width: 1280, height: 800 } : {}) });
  await app.waitFor("label:/^Encrypted\\. About this conversation/", { timeout: 20_000 });
  return app;
}

for (const platform of ["ios", "android"] as const) {
  test(`${platform}: the list is a menu beside the chat`, async () => {
    const app = await start(platform);
    expect(app.shows("id:composer")).toBe(true);
    await app.type("id:composer", "half a thought");
    await app.press("role:button[Open sidebar]");
    await app.waitFor(`text:${TITLE}`);
    if (platform === "android") {
      await app.back();
      expect(app.shows(`text:${TITLE}`)).toBe(false);
      await app.press("role:button[Open sidebar]");
    }
    await app.press(`text:${TITLE}`);
    await app.waitFor("id:transcript");
    expect(app.value("id:composer")).toBe("");
    await app.press("role:button[Open sidebar]");
    await app.press("role:dialog >> role:button[New chat]");
    await app.waitFor("id:composer");
    expect(app.value("id:composer")).toBe("half a thought");
  }, 60_000);
}

for (const platform of ["ios", "android"] as const) {
  test(`${platform}: the settings are a page, with the way back to the chat`, async () => {
    const app = await start(platform);
    await app.type("id:composer", "half a thought");
    const open = async () => {
      // The menu they are in is the phone's own.
      await app.keyboard.press("mod+,");
      await app.waitFor("text:Custom instructions");
    };
    await open();
    expect(app.shows("role:dialog")).toBe(false);
    await app.type("label:Custom instructions", "Be brief.");
    // A list opens over them, and closes to them.
    await app.press("label:Open: What is remembered");
    await app.waitFor("role:dialog");
    await app.back();
    await app.waitFor("text:Custom instructions");
    await app.back();
    expect(app.shows("text:Custom instructions")).toBe(false);
    expect(app.value("id:composer")).toBe("half a thought");
    await open();
    expect(app.value("label:Custom instructions")).toBe("Be brief.");
  }, 60_000);
}

test("on its side with the keyboard up, a phone shows the field and not the files above it", async () => {
  const app = await open(ENTRY, { platform: "android", width: 800, height: 393 });
  await app.waitFor("id:composer", { timeout: 20_000 });
  await app.paste("id:composer", { text: "word ".repeat(1000) });
  await app.waitFor("role:button[Remove Pasted text.txt]");
  await app.setKeyboardHeight(240);
  expect(app.shows("role:button[Remove Pasted text.txt]")).toBe(false);
  // One line, and sending beside it, above the keyboard.
  for (const text of ["", "One.\n\nTwo.\n\nThree."]) {
    await app.clear("id:composer");
    await app.type("id:composer", text);
    const field = app.layout("id:composer");
    const send = app.layout("role:button[Send]");
    if (!field || !send) throw new Error("not on screen");
    expect([field.height <= 48, send.x >= field.x + field.width, send.y + send.height <= 393 - 240]).toEqual([true, true, true]);
  }
  await app.setKeyboardHeight(0);
  await app.waitFor("role:button[Remove Pasted text.txt]");
  await app.waitFor("label:/^Model/");
}, 60_000);

test("a long message in a new chat keeps Send above the keyboard", async () => {
  const app = await open(ENTRY, { platform: "ios", width: 393, height: 852 });
  await app.waitFor("id:composer", { timeout: 20_000 });
  await app.setKeyboardHeight(336);
  await app.type("id:composer", Array(9).fill("A line.").join("\n"));
  const send = app.layout("role:button[Send]");
  if (!send) throw new Error("not on screen");
  expect(send.y + send.height).toBeLessThanOrEqual(852 - 336);
}, 60_000);

test("a long message in large text keeps Send above the edges of a phone's screen", async () => {
  const app = await open(ENTRY, { platform: "android", width: 411, height: 914, fontScale: 1.5, safeArea: { top: 52, bottom: 24 } });
  await app.waitFor("id:composer", { timeout: 20_000 });
  await app.type("id:composer", Array(9).fill("A line.").join("\n"));
  const send = app.layout("role:button[Send]");
  if (!send) throw new Error("not on screen");
  expect(send.y + send.height).toBeLessThanOrEqual(914 - 24);
}, 60_000);

test("a right click on a desktop opens the system's menu, and Undo brings a chat back", async () => {
  const app = await start("windows");
  await app.rightClick(`text:${TITLE}`);
  await app.chooseMenuItem("Move to the bin");
  await app.waitFor("role:button[Undo]");
  expect(app.shows(`text:${TITLE}`)).toBe(false);
  await app.press("role:button[Undo]");
  await app.waitFor(`text:${TITLE}`);
}, 60_000);
