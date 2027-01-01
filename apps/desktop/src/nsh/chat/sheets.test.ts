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

test("on an upright iPhone the buttons of a sheet stand above the keyboard, and are back at the foot without it", async () => {
  const [width, height, keyboard] = [402, 874, 335];
  const app = await open("./demo/Bare.tsx", { platform: "ios", width, height, safeArea: { top: 62, bottom: 34 } });
  await app.waitFor("label:/^Encrypted\\. About this conversation/", { timeout: 20_000 });
  await app.press("label:Open sidebar");
  await app.press("label:New project");
  const create = "role:button[Create]";
  await app.waitFor(create);
  const foot = () => { const at = app.layout(create)!; return at.y + at.height; };
  const before = foot();
  await app.setKeyboardHeight(keyboard);
  await app.type("label:Name", "The garden");
  for (const selector of [create, "role:button[Cancel]", "label:Close", "label:Name"]) {
    const at = app.layout(selector);
    expect({ selector, clipped: at?.clipped, above: at!.y >= 0 && at!.y + at!.height <= height - keyboard }).toEqual({ selector, clipped: false, above: true });
  }
  await app.setKeyboardHeight(0);
  expect(foot()).toBe(before);
}, 60_000);

test("on an iPhone the button of a sheet with little in it stands at the foot, right above the keyboard", async () => {
  // A large one: with less room left the content fills any sheet.
  const [width, height, keyboard] = [440, 956, 345];
  const app = await open("./demo/Bare.tsx", { platform: "ios", width, height, safeArea: { top: 62, bottom: 34 } });
  await app.waitFor("label:/^Encrypted\\. About this conversation/", { timeout: 20_000 });
  // The menu they are in is the phone's own.
  await app.keyboard.press("mod+,");
  await app.waitFor("role:button[Memory]");
  await app.press("role:button[Memory]");
  await app.press("role:switch[Remember things across chats]");
  await app.back();
  await app.back();
  await app.type("id:composer", "I live in Lisbon. Where can I swim?");
  await app.press("role:button[Send]");
  await app.waitFor("label:/^Remembered: /", { timeout: 20_000 });
  await app.press("label:/^Remembered: /");
  await app.waitFor("role:button[Done]");
  await app.setKeyboardHeight(keyboard);
  const { y, height: tall } = app.layout("role:button[Done]")!;
  const room = height - keyboard - y - tall;
  // The footer has the same 20 points of padding above the keyboard as above the safe area.
  expect(room).toBe(20);
}, 60_000);

test("the list of models stays open when the keyboard for its search comes on a phone on its side", async () => {
  const app = await open("./demo/Bare.tsx", { platform: "android", width: WIDTH, height: HEIGHT, safeArea: { top: 24, bottom: 16 } });
  await app.waitFor("label:/^Encrypted\\. About this conversation/", { timeout: 20_000 });
  await app.press("label:/^Model: /");
  await app.waitFor("label:Search models");
  await app.setKeyboardHeight(KEYBOARD);
  await app.type("label:Search models", "qwen");
  expect(app.value("label:Search models")).toBe("qwen");
}, 60_000);

test("where a keyboard leaves no room for a head and a field, the head of a sheet scrolls with its content, and its button works", async () => {
  // Chrome on Android leaves 71.
  const left = 71;
  const app = await open("./demo/Bare.tsx", { platform: "android", width: WIDTH, height: HEIGHT, safeArea: { top: 0, bottom: 0 } });
  await app.waitFor("label:/^Encrypted\\. About this conversation/", { timeout: 20_000 });
  await app.press("label:Open sidebar");
  await app.press("label:New project");
  await app.type("label:Name", "The garden");
  await app.setKeyboardHeight(HEIGHT - left);
  const top = (selector: string) => app.layout(selector)!.y;
  const seen = (selector: string) => top(selector) >= 0 && top(selector) + app.layout(selector)!.height <= left;
  await app.type("label:Name", " by the lake");
  const before = top("label:Close");
  await app.scroll("label:Name", 40);
  expect(top("label:Close")).toBe(before - 40);
  await app.scroll("label:Name", -200);
  for (const selector of ["label:Close", "role:button[Create]"]) expect({ selector, seen: seen(selector) }).toEqual({ selector, seen: true });
  expect(app.value("label:Name")).toBe("The garden by the lake");
  await app.press("role:button[Create]");
  await app.waitFor("text:The garden by the lake");
  expect(app.layout("label:Name")).toBeNull();
}, 60_000);

for (const [demo, reason] of [["Hardware check fails", "Verification failed"], ["Service does not answer", "The service could not be reached"]] as const) {
  test(`with one row left for the message box, it still says why nothing can be sent: ${demo}`, async () => {
    const app = await open("./demo/Bare.tsx", { platform: "android", width: WIDTH, height: HEIGHT });
    await app.waitFor("label:/^Encrypted\\. About this conversation/", { timeout: 20_000 });
    await app.press("label:Demo");
    await app.press(`text:${demo}`);
    await app.waitFor(`text:/^${reason}/`, { timeout: 20_000 });
    // Under the height that a browser's page keeps its bar at. An app always has it.
    const left = 111;
    await app.setKeyboardHeight(HEIGHT - left);
    await app.type("label:Message", "Hello");
    const sign = `role:button[/${reason}/]`;
    await app.waitFor(sign);
    for (const selector of [sign, "label:Message", "label:Send"]) {
      const at = app.layout(selector);
      expect({ selector, clipped: at?.clipped, whole: at!.y >= 0 && at!.y + at!.height <= left }).toEqual({ selector, clipped: false, whole: true });
    }
    await app.press(sign);
    expect(app.value("label:Message")).toBe("Hello");
  }, 60_000);
}

test("before a file leaves a project for good the app says that it cannot be brought back", async () => {
  const app = await open("./demo/Bare.tsx", { platform: "windows", width: 1280, height: 900 });
  await app.waitFor("text:Home renovation", { timeout: 20_000 });
  await app.press("text:Home renovation");
  await app.waitFor("label:Edit project");
  await app.press("label:Edit project");
  await app.waitFor("role:button[Save]");
  const files = () => app.count("label:/^Remove /");
  const before = files();
  expect(before > 0).toBe(true);
  await app.press("label:/^Remove /");
  await app.press("role:button[Save]");
  await app.waitFor("text:Remove these files from the project?");
  expect(app.texts().some((text) => text.includes("they cannot be brought back here"))).toBe(true);
  await app.press("role:button[Remove and save]");
  await app.waitFor("label:Edit project");
  await app.press("label:Edit project");
  await app.waitFor("role:button[Save]");
  expect(files()).toBe(before - 1);
}, 60_000);
