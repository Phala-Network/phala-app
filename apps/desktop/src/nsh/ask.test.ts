import { type App, expect, open, test } from "nsh/test";

/** `keys` are those the system gives to the app. */
async function start(given: (keys: string) => boolean = () => true, os: "macos" | "linux" = "macos") {
  const asked: string[] = [];
  const app = await open("./AskPreview.tsx", { platform: os, width: 1280, height: 800, modules: { "nsh/desktop": {
    "GlobalShortcut.register": async (keys: string) => { asked.push(keys); return given(keys); },
  } } });
  await app.waitFor("label:/^Encrypted\\. About this conversation/", { timeout: 20_000 });
  return { app, asked };
}
const FIELD = "label:Ask in a new chat";
const askIn = async (app: App, field: string, question: string) => { await app.waitFor(field); await app.type(field, question); await app.submit(field); };
const openWindow = async (app: App) => { await app.keyboard.press("mod+shift+u"); await app.waitUntil(() => app.windowIds().includes("ask")); };

test("the small window answers, goes on in the same chat, and leaves the open one alone", async () => {
  const { app } = await start();
  await app.type("id:composer", "half a thought");
  await openWindow(app);
  await askIn(app, FIELD, "How tall is it?");
  await app.waitFor("text:/^This is a sample reply/", { timeout: 60_000 });
  await app.waitFor("label:Copy reply", { timeout: 60_000 });
  await askIn(app, "label:Ask more about it", "And how wide?");
  await app.waitFor("label:Copy reply", { timeout: 60_000 });
  expect(app.value("id:composer")).toBe("half a thought");
  await app.press("role:button[Open chat]");
  await app.waitUntil(() => !app.windowIds().includes("ask"));
  await app.waitFor("id:transcript");
  await app.waitFor("text:How tall is it?");
  await app.waitFor("text:And how wide?");
}, 150_000);

test("closed with Escape it keeps what was written, and says so when it cannot be sent", async () => {
  const { app } = await start();
  await app.press("role:button[Demo]");
  await app.press("text:Offline");
  await openWindow(app);
  await askIn(app, FIELD, "Is it raining?");
  await app.waitFor("text:/^Not sent/");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.windowIds().includes("ask"));
  await openWindow(app);
  await app.waitFor(FIELD);
  expect(app.value(FIELD)).toBe("Is it raining?");
}, 90_000);

test("no keys are taken until they are wanted, and keys another app has are named", async () => {
  const { app, asked } = await start(() => false);
  expect(asked).toEqual([]);
  await app.keyboard.press("mod+,");
  await app.press("label:Ask from anywhere");
  await app.waitFor("text:/^Another app uses/");
  expect(asked).toEqual(["alt+shift+space"]);
}, 90_000);

// Linux, as the simulated Mac hands no raw keys to a view.
test("other keys can be chosen, and Linux says that the desktop decides", async () => {
  const { app, asked } = await start((keys) => keys === "ctrl+alt+j", "linux");
  await app.keyboard.press("mod+,");
  await app.press("label:Ask from anywhere");
  await app.waitFor("text:/^Your desktop did not give/");
  await app.press("label:/^Change the keys/");
  await app.waitFor("text:/^Hold two of/");
  await app.keyboard.press("ctrl+j");
  await app.keyboard.press("ctrl+alt+j");
  await app.waitFor("text:/Your desktop may ask you first/");
  await app.waitFor("label:/^Change the keys: .*J/");
  expect(asked).toEqual(["ctrl+alt+space", "ctrl+alt+j"]);
}, 90_000);
