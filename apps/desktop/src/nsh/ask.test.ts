import { type App, expect, open, test } from "nsh/test";

async function start(register = true): Promise<App> {
  const app = await open("./AskPreview.tsx", { platform: "macos", width: 1280, height: 800, modules: { "nsh/desktop": { "GlobalShortcut.register": async () => register } } });
  await app.waitFor("label:/^Encrypted\\. About this conversation/", { timeout: 20_000 });
  return app;
}
const FIELD = "label:Ask in a new chat";

test("a question from the small window is asked in a new chat, and the draft of the main window stays", async () => {
  const app = await start();
  await app.type("id:composer", "half a thought");
  await app.keyboard.press("mod+shift+u");
  await app.waitUntil(() => app.windowIds().includes("ask"));
  await app.waitFor(FIELD);
  await app.type(FIELD, "How tall is it?");
  await app.submit(FIELD);
  await app.waitUntil(() => !app.windowIds().includes("ask"));
  await app.waitFor("id:transcript");
  await app.waitFor("label:Stop the reply", { state: "gone", timeout: 60_000 });
  expect(app.value("id:composer")).toBe("");
  await app.press("role:button[New chat]");
  expect(app.value("id:composer")).toBe("half a thought");
}, 90_000);

test("closed with Escape it keeps what was written, and what cannot be sent waits in a new chat", async () => {
  const app = await start();
  await app.press("role:button[Demo]");
  await app.press("text:Offline");
  await app.keyboard.press("mod+shift+u");
  await app.waitFor(FIELD);
  await app.type(FIELD, "Is it raining?");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.windowIds().includes("ask"));
  await app.keyboard.press("mod+shift+u");
  await app.waitFor(FIELD);
  expect(app.value(FIELD)).toBe("Is it raining?");
  await app.submit(FIELD);
  await app.waitUntil(() => !app.windowIds().includes("ask"));
  expect(app.value("id:composer")).toBe("Is it raining?");
}, 90_000);

test("an open temporary chat stays, and the new one is a press away", async () => {
  const app = await start();
  await app.press("label:Start a temporary chat");
  await app.type("id:composer", "between us");
  const ask = async (question: string) => {
    await app.keyboard.press("mod+shift+u");
    await app.waitFor(FIELD);
    await app.type(FIELD, question);
    await app.submit(FIELD);
    await app.waitUntil(() => !app.windowIds().includes("ask"));
  };
  await ask("How tall is it?");
  await app.waitFor("text:Asked in a new chat.");
  expect(app.value("id:composer")).toBe("between us");
  await app.press("role:button[Demo]");
  await app.press("text:Offline");
  await ask("Is it raining?");
  await app.waitFor("text:/^Not sent/");
  expect(app.value("id:composer")).toBe("between us");
  await app.press("role:button[Open]");
  expect(app.value("id:composer")).toBe("Is it raining?");
}, 90_000);

test("the settings say when another app has the keys", async () => {
  const app = await start(false);
  await app.keyboard.press("mod+,");
  await app.waitFor("text:/^Another app uses/");
  await app.press("label:Ask from anywhere");
  await app.waitFor("text:/opens a small window/");
}, 60_000);
