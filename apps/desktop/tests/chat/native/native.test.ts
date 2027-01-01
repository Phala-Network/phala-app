// The native app against the chat service as it is. Every opened app is a device of its own.
import { type App, expect, open, test } from "nsh/test";

async function start(): Promise<App> {
  return open("./App.tsx", { platform: "linux", width: 1280, height: 800, network: "live" });
}

/** In all that this device sent. */
async function noKeyLeft(app: App) {
  await app.press("role:button[Look for keys]");
  expect(app.texts().filter((text) => /^(No key left|A (key|recovery code) left|The recording)/.test(text))).toEqual(["No key left"]);
}

test("a chat made in the native app opens in another one with the recovery code, and no key leaves either, not even on signing out", async () => {
  const app = await start();
  await app.waitFor("role:button[Create recovery code]", { timeout: 20_000 });
  await app.press("role:button[Create recovery code]");
  const code = app.texts().find((text) => /^([0-9A-Z]{5}-){4}[0-9A-Z]{6}$/.test(text))!;
  await app.press("role:button[I wrote it down]");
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

  // A file, and a link.
  await other.paste("id:composer", { text: "word ".repeat(1000) });
  await other.waitFor("role:button[Remove Pasted text.txt]");
  await other.type("id:composer", "With a file");
  await other.press("role:button[Send]");
  await other.waitFor("text:/^You said: File: Pasted text/", { timeout: 20_000 });
  await other.press("role:button[Share…]");
  await other.waitUntil(() => other.enabled("role:button[Create link]"), { timeout: 20_000 });
  await other.press("role:button[Create link]");
  await other.waitFor("text:The link is ready.", { timeout: 20_000 });
  await other.press("role:button[Close]");
  // Signing out, which also ends the link.
  await other.press("label:/^Account: /");
  await other.press("text:Sign out");
  await other.press("role:checkbox[Turn off 1 shared link]");
  await other.press("role:button[Sign out]");
  await other.waitFor("role:button[Continue with Phala]", { timeout: 20_000 });

  // A device that starts afresh.
  const fresh = await start();
  await fresh.waitFor("role:button[Lost your recovery code?]", { timeout: 20_000 });
  await fresh.press("role:button[Lost your recovery code?]");
  await fresh.press("role:button[Start new chats]");
  await fresh.press("role:button[I wrote it down]");
  await fresh.waitFor("label:/^Encrypted\\. About this conversation/", { timeout: 20_000 });
  for (const each of [app, other, fresh]) await noKeyLeft(each);
}, 120_000);

test("chats start with a passkey alone, and a new code takes the place of the old one, on every device", async () => {
  const app = await open("./Keys.tsx", { platform: "linux", network: "live" });
  await app.waitFor("text:/^(Passed|Failed)/", { timeout: 40_000 });
  expect(app.texts()).toEqual(["Passed"]);
}, 60_000);
