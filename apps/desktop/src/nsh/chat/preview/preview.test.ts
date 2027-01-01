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
  app.onDialog(() => "Turn on");
  // The menu has it once the service has said what it can do.
  for (let tries = 0; tries < 50; tries++) {
    await app.press("role:button[Add]");
    if (app.menu()?.some(({ label }) => label === "Use a computer")) break;
    await app.closeMenu();
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await app.chooseMenuItem("Use a computer");
  await app.type("id:composer", "Make a report");
  await app.keyboard.press("enter");
  await app.waitFor("role:button[Open sales.csv]", { timeout: 20_000 });
  await app.press("role:button[Open sales.csv]");
  await app.waitFor("text:Short month, one holiday");
  await app.press("role:button[Open sales-report-january-to-june-2026.pdf]");
  await app.waitFor("text:/cannot be shown here/");
}, 60_000);
