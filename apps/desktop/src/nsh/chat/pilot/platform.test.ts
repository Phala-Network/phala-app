// Drives the pilot on a real platform: nsh test src/nsh/chat/pilot/platform.test.ts --target ios
// Screenshots go to shots/ in the current directory, timings to the log.
import { type App, expect, open, test } from "nsh/test";

const ENTRY = "../../../../App.tsx";
const LONG = "Plan 24 weeks of marathon training";

const mark = (name: string, value: unknown) => console.log(`measure ${name} ${JSON.stringify(value)}`);

async function timed(name: string, step: () => Promise<unknown>) {
  const start = Date.now();
  await step();
  mark(name, Date.now() - start);
}

/** Opens the app once its sample check has passed. */
async function start(): Promise<App> {
  const app = await open(ENTRY);
  await app.waitFor("label:/^Encrypted\\. About this conversation/", { timeout: 20_000 });
  return app;
}

async function demo(app: App, state: string) {
  await app.press("role:button[Demo]");
  await app.waitFor(`text:${state}`);
  await app.press(`text:${state}`);
}

async function choose(app: App, title: string) {
  if (app.shows("role:button[Conversations]")) await app.press("role:button[Conversations]");
  await app.waitFor(`text:${title}`);
  await app.press(`text:${title}`);
}

test("shows a new chat, light and dark", async () => {
  await timed("open", async () => {
    const app = await start();
    for (const scheme of ["light", "dark"] as const) {
      await app.setColorScheme(scheme);
      await app.screenshot(`shots/new-chat-${scheme}.png`);
    }
    mark("accessibility", app.accessibility());
  });
}, 120_000);

test("opens and scrolls 200 messages", async () => {
  const app = await start();
  await demo(app, "200 messages");
  await app.waitFor("label:/^Encrypted\\. About this conversation/", { timeout: 20_000 });
  await timed("open-200", async () => {
    await choose(app, "200 messages");
    await app.waitFor("id:transcript");
  });
  await app.wait(1000);
  await app.screenshot("shots/200-messages-end.png");
  await timed("scroll-up-8000", () => app.scroll("id:transcript", -8000));
  await app.screenshot("shots/200-messages-middle.png");
  await timed("scroll-down-4000", () => app.scroll("id:transcript", 4000));
  await app.waitFor("label:Go to the latest message");
}, 180_000);

test("a long reply grows below its question, and is followed only when asked", async () => {
  const app = await start();
  await app.press(`text:${LONG}`);
  await app.waitFor("label:Stop the reply");
  await timed("stream-followed", async () => {
    await app.wait(2000);
    const place = app.layout("text:Week 1")?.y;
    await app.waitFor("label:Go to the latest message", { timeout: 20_000 });
    expect(app.layout("text:Week 1")?.y).toBe(place);
    await app.screenshot("shots/streaming.png");
    await app.press("label:Go to the latest message");
    await app.waitFor("label:Go to the latest message", { state: "gone" });
    await app.waitFor("label:Stop the reply", { state: "gone", timeout: 120_000 });
  });
  await app.screenshot("shots/streamed.png");
}, 180_000);

test("keeps the place of a reader while a reply streams", async () => {
  const app = await start();
  await app.press(`text:${LONG}`);
  await app.waitFor("label:Stop the reply");
  await app.waitFor("label:Go to the latest message", { timeout: 20_000 });
  await app.press("label:Go to the latest message");
  await app.wait(3000);
  await app.scroll("id:transcript", -300);
  await app.waitFor("label:Go to the latest message");
  await app.wait(300);
  const heading = "text:Week 1";
  const before = app.layout(heading);
  await app.wait(3000);
  mark("reader-place", { before, after: app.layout(heading) });
  await app.screenshot("shots/reader-place.png");
  await app.press("label:Go to the latest message");
  await app.waitFor("label:Go to the latest message", { state: "gone" });
  await app.press("label:Stop the reply");
  await app.waitFor("text:You stopped this reply.");
}, 120_000);

test("types and sends with the platform's keyboard", async () => {
  const app = await start();
  await app.type("id:composer", "Hello from this platform");
  await app.screenshot("shots/typing.png");
  await app.press("role:button[Send]");
  await app.waitFor("text:Hello from this platform");
  expect(app.value("id:composer")).toBe("");
  await app.waitFor("label:Stop the reply", { state: "gone", timeout: 60_000 });
  await app.screenshot("shots/sent.png");
}, 120_000);

test("blocks sending when the check fails", async () => {
  const app = await start();
  await demo(app, "Hardware check fails");
  await app.waitFor("text:/Sending is blocked until/");
  await app.screenshot("shots/failed.png");
}, 60_000);
