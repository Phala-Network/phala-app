import { expect, open, test } from "nsh/test";

for (const width of [1280, 800]) {
  test(`at a width of ${width} a preview leaves with the chat, and is back with it`, async () => {
    const app = await open("../demo/Beside.tsx", { platform: "macos", width, height: 800 });
    await app.waitFor("text:Tip calculator", { timeout: 20_000 });
    await app.press("text:Tip calculator");
    await app.waitFor("role:button[Open A stamp]");
    await app.press("role:button[Open A stamp]");
    await app.waitFor("text:Source");
    await app.keyboard.press("mod+shift+u");
    await app.waitFor("text:Another page");
    expect(app.texts()).not.toContain("Source");
    await app.keyboard.press("mod+shift+u");
    await app.waitFor("text:Source");
  }, 60_000);
}

test("in an app, too, a table that a model gave opens, and a PDF that cannot be read here says so", async () => {
  const app = await open("../demo/Beside.tsx", { platform: "macos", width: 1280, height: 900 });
  await app.waitFor("text:Tip calculator", { timeout: 20_000 });
  // It is there once the service has said what it can do.
  await app.waitFor("role:button[Budget in Excel]", { timeout: 20_000 });
  await app.press("role:button[Budget in Excel]");
  await app.keyboard.press("enter");
  await app.waitFor("role:button[Open sales.csv]", { timeout: 20_000 });
  await app.press("role:button[Open sales.csv]");
  await app.waitFor("text:Short month, one holiday");
  await app.press("role:button[Open sales-report-january-to-june-2026.pdf]");
  await app.waitFor("text:/cannot be shown here/");
}, 60_000);
