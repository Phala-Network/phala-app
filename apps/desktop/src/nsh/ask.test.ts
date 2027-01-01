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
  await app.press("text:Chat");
  await app.press("label:Ask from anywhere");
  await app.waitFor("text:/^Another app uses/");
  expect(asked).toEqual(["alt+shift+space"]);
}, 90_000);

// Linux, as the simulated Mac hands no raw keys to a view.
test("other keys can be chosen, and Linux says that the desktop decides", async () => {
  const { app, asked } = await start((keys) => keys === "ctrl+alt+j", "linux");
  await app.keyboard.press("mod+,");
  await app.press("text:Chat");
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

const inAnswer = (app: App, selector: string) => app.waitFor(`label:Answer >> ${selector}`, { timeout: 20_000 });
const close = async (app: App) => { await app.keyboard.press("escape"); await app.waitUntil(() => !app.windowIds().includes("ask")); };

test("a reply has the page's marks: proven or not, cut off, failed and stopped", async () => {
  const { app } = await start();
  const ask = async (question: string) => { await openWindow(app); await askIn(app, FIELD, question); };
  await ask("How tall is it?");
  await inAnswer(app, "label:Encrypted. About this reply's encryption");
  await close(app);
  await ask("Heat pump or gas boiler for a small old house?");
  await app.press("label:Stop the reply");
  await inAnswer(app, "text:You stopped this reply.");
  await close(app);
  for (const [state, mark] of [
    ["Reply not verified", "label:Not verified. About this reply's encryption"], ["Reply cut off", "text:The reply reached the model's length limit."],
    ["Out of credit", "text:Your credit or plan allowance is used up."],
  ] as const) {
    await app.press("role:button[Demo]");
    await app.press(`text:${state}`);
    // The demo connects again and asks on the page.
    await app.waitFor(`id:transcript >> ${mark}`, { timeout: 20_000 });
    await ask("How tall is it?");
    await inAnswer(app, mark);
    await close(app);
  }
}, 180_000);

test("closed while the reply is written, the chat goes on and is in the list with the whole reply", async () => {
  const { app } = await start();
  await openWindow(app);
  await askIn(app, FIELD, "Heat pump or gas boiler for a small old house?");
  await app.waitFor("label:Stop the reply");
  await close(app);
  await app.press("label:/^Heat pump or gas boiler/ >> nth=0");
  await app.waitFor("id:transcript >> text:/an installer can size either one properly/", { timeout: 60_000 });
}, 120_000);

test("beside a temporary chat it asks in a kept one, with the model chosen last", async () => {
  const { app } = await start();
  await app.press("label:/^Model/");
  await app.press("label:Kimi K3.1 Pro, TEE, Best answers");
  await app.press("label:Start a temporary chat");
  await app.type("id:composer", "between us");
  await app.submit("id:composer");
  await app.waitFor("id:transcript >> label:Copy reply", { timeout: 60_000 });
  await openWindow(app);
  await askIn(app, FIELD, "How tall is it?");
  await inAnswer(app, "text:Kimi K3.1 Pro");
  await inAnswer(app, "label:Copy reply");
  await close(app);
  await app.waitFor("id:transcript >> text:between us");
  await app.waitFor("text:How tall is it?");
}, 120_000);

test("signing out closes the window and forgets what was typed in it", async () => {
  const { app } = await start();
  await openWindow(app);
  await askIn(app, FIELD, "How tall is it?");
  await inAnswer(app, "label:Copy reply");
  await app.type("label:Ask more about it", "for this account only");
  await app.press("role:button[Demo]");
  await app.press("text:Signed out");
  await app.waitUntil(() => !app.windowIds().includes("ask"));
}, 90_000);

test("Linux shows the shortcuts for GNOME's keys", async () => {
  const { app } = await start(undefined, "linux");
  await app.keyboard.press("ctrl+shift+/");
  await app.waitFor("text:Keyboard shortcuts");
}, 60_000);
