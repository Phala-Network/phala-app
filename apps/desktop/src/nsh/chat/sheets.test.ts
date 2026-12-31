import { expect, open, test } from "nsh/test";

/** A phone on its side, in points, with the keyboard up. */
const KEYBOARD = 261;
const [WIDTH, HEIGHT] = [866, 411];

for (const platform of ["android", "ios"] as const) {
  test(`with the keyboard up on a phone on its side, the field and the buttons of a sheet are in reach: ${platform}`, async () => {
    const app = await open("./demo/Bare.tsx", { platform, width: HEIGHT, height: WIDTH, safeArea: { top: 24, bottom: 16 } });
    await app.waitFor("label:/^Encrypted\\. About this conversation/", { timeout: 20_000 });
    await app.press("label:Open sidebar");
    await app.press("label:New project");
    await app.type("label:Name", "The garden");
    await app.setKeyboardHeight(KEYBOARD);
    await app.setViewport(WIDTH, HEIGHT);
    // A phone scrolls to the field by itself once the keyboard is up. Here only the room for it is checked.
    await app.scroll("label:Name", 24);
    const inReach = (selector: string) => { const at = app.layout(selector); expect({ selector, clipped: at?.clipped, above: at!.y >= 0 && at!.y + at!.height <= HEIGHT - KEYBOARD }).toEqual({ selector, clipped: false, above: true }); };
    for (const selector of ["label:Close", "role:button[Create]", "label:Name"]) inReach(selector);
    await app.type("label:Name", " by the lake");
    expect(app.value("label:Name")).toBe("The garden by the lake");
    await app.setKeyboardHeight(0);
    await app.setViewport(HEIGHT, WIDTH);
    expect(app.value("label:Name")).toBe("The garden by the lake");
  }, 60_000);
}

test("the list of models stays open when the keyboard for its search comes on a phone on its side", async () => {
  const app = await open("./demo/Bare.tsx", { platform: "android", width: WIDTH, height: HEIGHT, safeArea: { top: 24, bottom: 16 } });
  await app.waitFor("label:/^Encrypted\\. About this conversation/", { timeout: 20_000 });
  await app.press("label:/^Model: /");
  await app.waitFor("label:Search models");
  await app.setKeyboardHeight(KEYBOARD);
  await app.type("label:Search models", "qwen");
  expect(app.value("label:Search models")).toBe("qwen");
}, 60_000);
