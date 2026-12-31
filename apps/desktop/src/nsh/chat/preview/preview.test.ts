import { expect, open, test } from "nsh/test";

for (const width of [1280, 800]) {
  test(`at a width of ${width} a preview leaves with the chat, and is back with it`, async () => {
    const app = await open("../demo/Beside.tsx", { platform: "macos", width, height: 800 });
    await app.waitFor("text:Tip calculator", { timeout: 20_000 });
    await app.press("text:Tip calculator");
    await app.waitFor("role:button[Open A stamp]");
    await app.press("role:button[Open A stamp]");
    await app.waitFor("text:Preview: A stamp");
    await app.keyboard.press("mod+shift+u");
    await app.waitFor("text:Another page");
    expect(app.texts()).not.toContain("Preview: A stamp");
    await app.keyboard.press("mod+shift+u");
    await app.waitFor("text:Preview: A stamp");
  }, 60_000);
}
