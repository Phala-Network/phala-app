// The whole desktop app: desktop.sh.
import { expect, open, test } from "nsh/test";

const long = { timeout: 30_000 };

test("signs in with the browser flow, sends, switches what pays, the account and back, and signs out", async () => {
  const app = await open("./App.tsx", { platform: "linux", width: 1200, height: 800, network: "live" });
  await app.waitFor("role:button[Continue with Phala]", long);
  await app.press("role:button[Continue with Phala]");
  await app.waitFor("role:button[Create recovery code]", long);
  await app.press("role:button[Create recovery code]");
  await app.press("role:button[I wrote it down]");
  await app.waitFor("label:/^Encrypted\\. About this conversation/", long);
  // Nothing can be sent before the models are there.
  await app.waitFor("text:Echo", long);
  await app.type("id:composer", "Hello from the desktop");
  await app.press("role:button[Send]");
  await app.waitFor("text:You said: Hello from the desktop", long);
  // On real hardware the gateway is a stand-in, which nothing proves.
  await app.waitFor("label:/^(Encrypted|Not verified|Not proven)\\. About this reply/", long);
  // Another way to pay, and back to the first without the browser.
  await app.press("label:/^Account: /");
  await app.press("text:Plan and usage");
  await app.press("label:Change");
  await app.waitFor("label:Test · Balance", long);
  await app.press("role:button[Add another…]");
  // The list closes with it, and the menu's foot tells what pays.
  await app.waitFor("text:· Studio", long);
  await app.press("label:Change");
  await app.waitFor("label:Studio · Balance", long);
  await app.press("label:Test · Balance");
  await app.press("label:Close");
  await app.press("text:A title from the model");
  await app.waitFor("id:composer", long);
  await app.type("id:composer", "Paid by the first");
  await app.press("role:button[Send]");
  await app.waitFor("text:You said: Paid by the first", long);
  // To somebody else, while a reply is on its way: that takes nothing from the first one.
  const switchAccount = async () => {
    await app.press("label:/^Account: /");
    await app.press("text:Switch account");
    await app.press("role:button[Continue with Phala]");
  };
  await app.type("id:composer", "On its way");
  // There is none until the reply before is whole.
  await app.waitFor("role:button[Send]", long);
  await app.press("role:button[Send]");
  await switchAccount();
  await app.waitFor("role:button[Create recovery code]", long);
  await app.press("role:button[Create recovery code]");
  await app.press("role:button[I wrote it down]");
  await app.waitFor("label:/^Encrypted\\. About this conversation/", long);
  expect(app.shows("text:You said: Hello from the desktop")).toBe(false);
  await switchAccount();
  // No code is asked for: the key is still here.
  await app.waitFor("text:A title from the model", long);
  await app.press("text:A title from the model");
  await app.waitFor("text:You said: Hello from the desktop", long);
  await app.press("label:/^Account: /");
  const started = performance.now();
  await app.press("text:Sign out");
  // The confirmation waits for other accounts, shared links and pending deletions.
  try {
    await app.waitFor("role:button[Sign out]", long);
  } catch (error) {
    console.log(`Sign-out confirmation missing after ${Math.round(performance.now() - started)} ms`);
    throw error;
  }
  console.log(`Sign-out confirmation appeared after ${Math.round(performance.now() - started)} ms`);
  await app.press("role:button[Sign out]");
  await app.waitFor("role:button[Continue with Phala]", long);
  expect(app.shows("text:You said: Hello from the desktop")).toBe(false);
  // Every key has ended at the provider.
  expect(app.shows("text:/could not be deleted/")).toBe(false);
  // The key is gone with the rest: signing in alone opens nothing.
  await app.press("role:button[Continue with Phala]");
  await app.waitFor("text:Unlock your chats", long);
}, 180_000);
