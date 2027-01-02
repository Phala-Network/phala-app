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
  test(platform + ": the last Memory editor and Save can scroll above the keyboard", async () => {
    const height = 874, keyboard = 335;
    const app = await open(ENTRY, { platform, width: 402, height });
    await app.waitFor("id:composer", { timeout: 20_000 });
    await app.keyboard.press("mod+,");
    await app.press("role:button[Memory]");
    for (let i = 1; i <= 9; i++) {
      await app.type("label:Add to the list", "Memory " + i);
      await app.press("role:button[Add]");
    }
    const editor = "label:Edit: Memory 1";
    await app.scroll("label:Add to the list", height);
    await app.press(editor);
    await app.setKeyboardHeight(keyboard);
    await app.type(editor, " updated");
    await app.scroll("role:button[Save]", height);
    for (const selector of ["role:button[Save]", editor]) {
      const rect = app.layout(selector);
      if (!rect || rect.clipped) throw new Error(selector + " is out of view");
      expect(rect.y + rect.height).toBeLessThanOrEqual(height - keyboard);
    }
    await app.press("role:button[Save]");
    await app.waitFor("text:Memory 1 updated");
  }, 60_000);

  test(`${platform}: the settings are a page, with the way back to the chat`, async () => {
    const app = await start(platform);
    await app.type("id:composer", "half a thought");
    const open = async () => {
      // The menu they are in is the phone's own.
      await app.keyboard.press("mod+,");
      await app.waitFor("role:button[General]");
      for (const pane of ["Account", "Plan and usage", "Chat", "Memory", "Privacy and security"]) {
        expect(app.shows(`role:button[${pane}]`)).toBe(true);
      }
      expect(app.shows("text:Custom instructions")).toBe(false);
    };
    await open();
    expect(app.shows("role:dialog")).toBe(false);
    await app.press("role:button[Plan and usage]");
    await app.waitFor("text:Allowance");
    expect(app.shows("label:Open: Billing")).toBe(platform === "android");
    // The payer sheet closes to the same pane. The next Back leads to the list.
    await app.press("label:Change");
    await app.waitFor("role:dialog");
    await app.back();
    await app.waitFor("text:Allowance");
    await app.back();
    await app.press("role:button[Privacy and security]");
    await app.waitFor("text:Your data");
    expect(app.shows("text:What is remembered")).toBe(false);
    await app.back();
    await app.press("role:button[Chat]");
    await app.type("label:Custom instructions", "Be brief.");
    await app.back();
    await app.waitFor("role:button[General]");
    await app.back();
    expect(app.shows("text:Custom instructions")).toBe(false);
    expect(app.value("id:composer")).toBe("half a thought");
    await open();
    await app.press("role:button[Chat]");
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
  const model = app.layout("label:/^Model/");
  if (!model || model.clipped) throw new Error("The model is out of view");
  expect(model.y + model.height).toBeLessThanOrEqual(393);
  expect(app.value("id:composer")).toBe("One.\n\nTwo.\n\nThree.");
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
