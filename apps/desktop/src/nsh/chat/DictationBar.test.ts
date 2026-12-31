import { type App, expect, open, type OpenOptions, test } from "nsh/test";

const SAID = "This is sample text. The demo does not listen to your recording.";
const FIELD = "id:composer";
const STOP = "label:Stop and turn into text";

async function start(platform: "macos" | "linux" = "macos", more: Partial<OpenOptions> = {}) {
  const app = await open("../AskPreview.tsx", { platform, ...more, width: 1280, height: 800 });
  await app.waitFor("label:/^Encrypted\\. About this conversation/", { timeout: 20_000 });
  return app;
}
const record = async (app: App, button = "label:Dictate") => { await app.waitFor(button, { timeout: 20_000 }); await app.press(button); await app.waitFor("text:/^\\d:\\d\\d$/"); };
const show = async (app: App, state: string) => { await app.press("role:button[Demo]"); await app.press(`text:${state}`); };
const holds = (app: App, text: string) => app.waitUntil(() => app.value(FIELD) === text, { timeout: 20_000 });
const inChat = (app: App, text: string) => app.waitFor(`id:transcript >> text:${text}`, { timeout: 20_000 });

test("Stop puts the text behind what is written, and Send sends both", async () => {
  const app = await start();
  await app.type(FIELD, "Note:");
  await record(app);
  await app.press(STOP);
  await holds(app, `Note: ${SAID}`);
  await record(app);
  await app.press("label:Send");
  await inChat(app, `Note: ${SAID} ${SAID}`);
}, 120_000);

test("what is sent while a reply is written waits in the queue", async () => {
  // Its menus are drawn by the app.
  const app = await start("linux");
  await app.type(FIELD, "Heat pump or gas boiler for a small old house?");
  await app.submit(FIELD);
  await record(app);
  await app.press("label:Send");
  await app.waitFor(`label:Queued messages >> text:${SAID}`, { timeout: 20_000 });
  expect(app.value(FIELD)).toBe("");
  // A message that is changed is saved, not sent.
  await app.press("label:/^Options for This is sample/");
  await app.press("text:Edit");
  await app.waitFor("text:Editing a queued message");
  await record(app);
  expect(app.count("label:Send")).toBe(0);
  await app.press(STOP);
  await holds(app, `${SAID} ${SAID}`);
}, 120_000);

test("Escape discards, Space stops and Enter sends", async () => {
  const app = await start();
  await record(app);
  await app.keyboard.press("escape");
  await app.waitFor("label:Dictate");
  await record(app);
  await app.keyboard.press("space");
  await holds(app, SAID);
  await record(app);
  await app.keyboard.press("enter");
  await inChat(app, `${SAID} ${SAID}`);
}, 120_000);

test("what cannot be sent stays in the field, and the reason is told", async () => {
  const app = await start();
  await show(app, "Reply not verified");
  await app.waitFor("id:transcript >> label:Copy reply", { timeout: 60_000 });
  await record(app);
  await app.press("label:Send");
  await holds(app, SAID);
  await app.waitFor("text:/^There is no valid proof/");
  await show(app, "Model unavailable");
  await app.waitFor("text:/^This chat's model/", { timeout: 20_000 });
  await record(app);
  await app.press("label:Send");
  await holds(app, SAID);
  await app.waitFor("text:/^Not sent\\./");
}, 150_000);

test("where nothing was heard, nothing is sent, not even what was typed", async () => {
  const app = await start("macos", { host: { params: { silent: true } } });
  await app.type(FIELD, "Note:");
  await record(app);
  await app.press("label:Send");
  await app.waitFor("text:Nothing was heard.", { timeout: 20_000 });
  expect(app.value(FIELD)).toBe("Note:");
  expect(app.count("label:Stop the reply")).toBe(0);
}, 60_000);

test("with a used-up plan nothing is sent, from the page or the small window", async () => {
  // Its menus are drawn by the app.
  const app = await start("linux");
  await app.press("label:/^Account: /");
  await app.press("text:Paid by");
  await app.press("label:/^Example studio, Pro plan/");
  await app.keyboard.press("escape");
  await app.waitFor("text:/^Your plan is used up/");
  await record(app);
  await app.press("label:Send");
  await holds(app, SAID);
  await app.waitFor("text:/^Not sent\\./");
  await app.keyboard.press("mod+shift+u");
  await app.waitUntil(() => app.windowIds().includes("ask"));
  await record(app, "label:Dictate >> nth=1");
  await app.press("label:Send >> nth=1");
  await app.waitFor("text:Not sent. The main window says why.", { timeout: 20_000 });
}, 120_000);

test("the last seconds before the longest recording count down, and then nothing is sent by itself", async () => {
  const app = await start("macos", { clock: {} });
  await record(app);
  await app.clock!.runFor(265_000);
  await app.waitFor("text:/^4:2\\d$/");
  await app.clock!.runFor(10_000);
  await app.waitFor("text:/^0:2\\d left$/");
  await app.clock!.runFor(30_000);
  await holds(app, SAID);
  await app.waitFor("text:/^Five minutes is the longest recording\\./");
}, 90_000);

test("another chat does not get what was said: it is sent, or stays, where it was recorded", async () => {
  const app = await start();
  const CHAT = "label:Flat sourdough";
  const OTHER = "label:Why the orders query is slow";
  await app.press(CHAT);
  await app.waitFor("id:transcript");
  await record(app);
  await app.press(OTHER);
  await app.waitFor("label:Dictate");
  expect(app.value(FIELD)).toBe("");
  await app.press(CHAT);
  await holds(app, SAID);
  await record(app);
  await app.press("label:Send");
  await app.press(OTHER);
  await app.waitFor("text:/orders/ >> nth=1");
  expect(app.value(FIELD)).toBe("");
  await app.press(CHAT);
  await inChat(app, `${SAID} ${SAID}`);
}, 150_000);

test("leaving a chat ends its recording, also for a chat where one failed", async () => {
  const app = await start();
  const FAILED = "label:Flat sourdough";
  const CHAT = "label:Why the orders query is slow";
  await show(app, "Out of credit");
  await inChat(app, "Show me the quadratic formula with an example");
  await app.press(FAILED);
  await record(app);
  await app.press(STOP);
  await app.waitFor("text:Try again", { timeout: 20_000 });
  await show(app, "Everything works");
  await app.press(CHAT);
  await record(app);
  await app.press(FAILED);
  await app.waitFor("text:Try again");
  await app.press(CHAT);
  await holds(app, SAID);
}, 150_000);

test("the small window asks what was said", async () => {
  const app = await start();
  await app.keyboard.press("mod+shift+u");
  await app.waitUntil(() => app.windowIds().includes("ask"));
  await record(app, "label:Dictate >> nth=1");
  await app.keyboard.press("escape");
  await app.waitFor("label:Ask in a new chat");
  await record(app, "label:Dictate >> nth=1");
  await app.press("label:Send");
  await app.waitFor(`label:Answer >> text:${SAID}`, { timeout: 20_000 });
}, 120_000);
