// What differs between the platforms, headless. The system menus of phones need a phone.
import { type App, expect, open, test } from "nsh/test";

const ENTRY = "../../../../App.tsx";
const TITLE = "Launch announcement";

async function start(platform: "ios" | "android" | "windows" | "linux"): Promise<App> {
  const app = await open(ENTRY, { platform, ...(platform === "windows" || platform === "linux" ? { width: 1280, height: 800 } : {}) });
  await app.waitFor("label:/^Encrypted\\. About this conversation/", { timeout: 20_000 });
  return app;
}

for (const platform of ["ios", "android"] as const) {
  test(`${platform}: the list is one step back from the chat`, async () => {
    const app = await start(platform);
    expect(app.shows("id:composer")).toBe(true);
    await app.type("id:composer", "half a thought");
    await app.back();
    await app.waitFor(`text:${TITLE}`);
    await app.press(`text:${TITLE}`);
    await app.waitFor("id:transcript");
    expect(app.value("id:composer")).toBe("");
    await app.back();
    await app.press("role:button[New chat]");
    await app.waitFor("id:composer");
    expect(app.value("id:composer")).toBe("half a thought");
  }, 60_000);
}

test("on its side with the keyboard up, a phone shows the field and not the files above it", async () => {
  const app = await open(ENTRY, { platform: "android", width: 800, height: 393 });
  await app.waitFor("id:composer", { timeout: 20_000 });
  await app.paste("id:composer", { text: "word ".repeat(1000) });
  await app.waitFor("role:button[Remove Pasted text.txt]");
  await app.setKeyboardHeight(240);
  expect(app.shows("role:button[Remove Pasted text.txt]")).toBe(false);
  expect(app.shows("id:composer")).toBe(true);
  await app.setKeyboardHeight(0);
  await app.waitFor("role:button[Remove Pasted text.txt]");
}, 60_000);

test("the safe answer is at the right on Windows, and at the left on Linux", async () => {
  for (const [platform, buttons] of [["windows", ["Move to the bin", "Delete for good now", "Cancel"]], ["linux", ["Cancel", "Move to the bin", "Delete for good now"]]] as const) {
    const app = await start(platform);
    await app.press("label:/^Account/");
    await app.press("text:Settings");
    await app.waitFor("role:button[Delete]");
    await app.press("role:button[Delete]");
    expect(app.dialogs().at(-1)?.buttons).toEqual([...buttons]);
  }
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
