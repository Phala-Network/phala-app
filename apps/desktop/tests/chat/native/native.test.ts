// The native app against the chat service as it is. Every opened app is a device of its own.
import { type App, expect, open, test } from "nsh/test";

async function start(): Promise<App> {
  return open("./App.tsx", { platform: "linux", width: 1280, height: 800, network: "live" });
}

test("a chat made in the native app opens in another one with the recovery code", async () => {
  const app = await start();
  await app.waitFor("role:button[Create recovery code]", { timeout: 20_000 });
  await app.press("role:button[Create recovery code]");
  const code = app.texts().find((text) => /^([0-9A-Z]{5}-){4}[0-9A-Z]{6}$/.test(text))!;
  await app.press("role:button[I have saved it]");
  await app.waitFor("label:/^Encrypted\\. About this conversation/", { timeout: 20_000 });
  await app.type("id:composer", "Hello from Linux");
  await app.press("role:button[Send]");
  await app.waitFor("text:You said: Hello from Linux", { timeout: 20_000 });
  await app.waitFor("label:/^Encrypted\\. About this reply/", { timeout: 20_000 });

  const other = await start();
  await other.waitFor("role:button[Unlock]", { timeout: 20_000 });
  await other.type("label:Recovery code", code);
  await other.press("role:button[Unlock]");
  await other.waitFor("text:A title from the model", { timeout: 20_000 });
  await other.press("text:A title from the model");
  await other.waitFor("text:You said: Hello from Linux", { timeout: 20_000 });
  await other.waitFor("label:/^Encrypted\\. About this reply/", { timeout: 20_000 });
  expect(other.shows("label:/^Not verified/")).toBe(false);
}, 120_000);

test("chats start with a passkey alone, and a new code takes the place of the old one, on every device", async () => {
  const app = await open("./Keys.tsx", { platform: "linux", network: "live" });
  await app.waitFor("text:/^(Passed|Failed)/", { timeout: 40_000 });
  expect(app.texts()).toEqual(["Passed"]);
}, 60_000);
