// The web app as it is, against the chat service as it is. Every browser context is
// a device of its own.
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { dataOf, findIn, problems, requestsOf } from "./leaks.ts";
import { record } from "./sent.mjs";
import { agree, CODE_KEPT, composer, declinePasskey, encrypted, firstChats, newUser, recoveryCode, reply, send, setUp, signIn, startNewChats, unlock, useModel, withCode } from "./steps.mjs";

const errors = [];
/** The service, the sign-in and what stands in for Intel. */
const outside = (url) => url.hostname === "127.0.0.1";
const { service: { addresses }, operator, impostors } = JSON.parse(await readFile(".nsh/run/settings.json", "utf8"));

const watch = (context) => {
  context.on("weberror", (event) => errors.push(event.error().message));
  // What the headers of the build forbid.
  context.on("console", (message) => { if (/Content.Security.Policy/i.test(message.text())) errors.push(message.text()); });
};

test.beforeEach(({ context }) => {
  errors.length = 0;
  watch(context);
});
test.afterEach(() => expect(errors).toEqual([]));

/** Only Chromium has a passkey device for tests. */
async function addPasskeyDevice(page) {
  const devtools = await page.context().newCDPSession(page);
  await devtools.send("WebAuthn.enable");
  const { authenticatorId } = await devtools.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal", hasResidentKey: true, hasUserVerification: true, hasPrf: true,
    isUserVerified: true, automaticPresenceSimulation: true,
  } });
  return { devtools, authenticatorId };
}

/** Answers in place of a server until the function it returns is called. The route itself stays: Firefox can fail to take one off. */
async function standIn(page, address, answer) {
  let on = true;
  await page.route(address, (route) => on ? answer(route) : route.continue());
  return () => { on = false; };
}

/** What the server says to a file that an update took away. */
const gone = (route) => route.fulfill({ status: 404, headers: { "cache-control": "no-store" }, body: "Gone" });
async function attachNotes(page) {
  await page.getByRole("button", { name: "Add", exact: true }).click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("menuitem", { name: "Add files" }).click();
  await (await chooser).setFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("The code word is lantern.") });
  await expect(page.getByRole("button", { name: "Remove notes.txt" })).toBeVisible();
}
/** The message has its reply. */
async function answered(page, text) {
  await expect(page.getByRole("heading", { name: `You: ${text}`, exact: true })).toBeVisible();
  await expect(reply(page, "Encrypted")).toHaveCount(1);
}
/** Sends another wording of the first message. */
async function editMessage(page, from, to) {
  await page.getByRole("heading", { name: `You: ${from}`, exact: true }).hover();
  await page.getByRole("button", { name: "Edit message" }).first().click();
  const field = page.getByRole("textbox", { name: "Edit message" });
  await expect(field).toHaveValue(from);
  await field.fill(to);
  await field.press("Enter");
}
const partMissing = (page) => page.getByRole("alert").getByText("A part of the app did not load. Try again. If that does not help, reload the page.");

/** For what needs an instance that takes new replies, or closes one to all tests: one at a time, in every browser. */
async function alone(task) {
  const lock = path.join(tmpdir(), "chat-instances");
  while (!await mkdir(lock).then(() => true, () => false)) await new Promise((resolve) => setTimeout(resolve, 100));
  try {
    await task();
  } finally {
    await rmdir(lock);
  }
}

async function openCodeSheet(page, user) {
  await page.getByRole("button", { name: `Account: ${user}` }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await page.getByRole("tab", { name: "Account", exact: true }).click();
  await page.getByRole("button", { name: "Save your recovery code" }).click();
}

/** After the passkey failed. */
async function makeCodeInstead(page) {
  await page.getByRole("button", { name: "My passkey does not work" }).click();
  await expect(page.getByText(/All your passkeys stop opening these chats\. Your other devices will ask for the new code\./)).toBeVisible();
  await page.getByRole("button", { name: "Make a new code" }).click();
}

/** Another device of the same user, with nothing on it yet. */
async function newDevice(browser) {
  const context = await browser.newContext();
  watch(context);
  return context.newPage();
}

test("a chat is there again after a reload, and on a second device with the recovery code", async ({ page, browser }) => {
  const user = newUser();
  const code = await setUp(page, user);
  await send(page, "Hello from the first device");
  await expect(page.getByText("You said: Hello from the first device")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Encrypted\. About this reply/ })).toBeVisible();

  await page.reload();
  await expect(page.getByText("You said: Hello from the first device")).toBeVisible();

  const second = await browser.newContext();
  const other = await second.newPage();
  await signIn(other, user);
  await unlock(other, code.toLowerCase().replaceAll("-", " "));
  await other.getByText("A title from the model").first().click();
  await expect(other.getByText("You said: Hello from the first device")).toBeVisible();
  await expect(other.getByRole("button", { name: /^Encrypted\. About this reply/ })).toBeVisible();
  await send(other, "And hello from the second");
  await expect(other.getByText("You said: And hello from the second")).toBeVisible();

  // The first one shows it by itself, and the next chat too.
  await expect(page.getByText("You said: And hello from the second")).toBeVisible();
  await other.getByRole("button", { name: "New chat" }).click();
  await send(other, "Another chat");
  await expect(other.getByText("You said: Another chat")).toBeVisible();
  // Its reply may count as new there.
  await expect(page.getByRole("navigation").getByRole("button", { name: /^A title from the model(, new reply)?$/ })).toHaveCount(2);
  await second.close();
});

const said = (page, text) => expect(page.getByText(`You said: ${text}`)).toBeVisible();
const NOT_HERE = "This chat is not in this account.";
const NOT_ASKED = "This chat is not on this device, and the service could not be asked for it. Check your connection and try again.";

async function startChat(page, text) {
  await send(page, text);
  await said(page, text);
  await expect(reply(page, "Encrypted")).toBeVisible();
  await expect.poll(() => page.url()).toMatch(/^http:\/\/localhost:8123\/#[0-9a-f-]{36}$/);
  return page.url();
}

/** The chats all have the title that the stand-in gives. The newest is on top. */
async function row(page, name, place) {
  const rows = page.getByRole("dialog", { name: "Chats" }).getByRole("button", { name });
  await expect(rows).toHaveCount(2);
  const tops = await rows.evaluateAll((all) => all.map((one) => one.getBoundingClientRect().top));
  return rows.nth(tops.indexOf([...tops].sort((a, b) => a - b)[place]));
}

test("tabs opened at the same moment all show the saved chats", async ({ page, context }) => {
  await setUp(page, newUser());
  const address = await startChat(page, "Seen in every tab");
  await page.goto("about:blank");
  const tabs = await Promise.all([1, 2, 3].map(() => context.newPage()));
  await Promise.all(tabs.map((tab) => tab.goto(address)));
  for (const tab of tabs) {
    await expect(encrypted(tab)).toBeVisible();
    await said(tab, "Seen in every tab");
    await expect(tab.getByRole("navigation").getByRole("button", { name: "A title from the model", exact: true })).toBeVisible();
    await expect(tab.getByText("Your saved chats could not be read.")).toHaveCount(0);
  }
});

test("back and forward go between the chats, and the address names a chat by its id alone", async ({ page }) => {
  await setUp(page, newUser());
  const steps = await page.evaluate(() => history.length);
  const first = await startChat(page, "First");
  expect(await page.evaluate(() => history.length)).toBe(steps);
  await page.getByRole("button", { name: "New chat" }).click();
  await expect(page).toHaveURL("/");
  const second = await startChat(page, "Second");
  await expect(page.getByRole("heading", { name: "A title from the model" })).toBeVisible();
  expect(await page.title()).toBe("Phala");

  await page.goBack();
  await said(page, "First");
  await expect(page).toHaveURL(first);
  await page.goForward();
  await said(page, "Second");
  await expect(page).toHaveURL(second);

  // Undo takes back the step too.
  const open = page.getByRole("region").getByRole("button", { name: /^Options for/ });
  await open.click();
  await page.getByRole("menuitem", { name: "Archive" }).click();
  await expect(page).toHaveURL("/");
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page).toHaveURL(second);
  await page.goBack();
  await said(page, "First");
  await page.goForward();
  await said(page, "Second");

  // A sheet goes first.
  await page.getByRole("button", { name: /^Account: / }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("dialog", { name: "Settings" })).toHaveCount(0);
  await expect(page).toHaveURL(second);

  await page.reload();
  await said(page, "Second");
  await expect(page).toHaveURL(second);
  // To a step from before the reload.
  await page.goBack();
  await said(page, "First");

  await page.getByRole("button", { name: "New chat" }).click();
  await page.getByRole("button", { name: "Start a temporary chat" }).click();
  await send(page, "Not kept");
  await said(page, "Not kept");
  await expect(page).toHaveURL("/");
  await page.goBack();
  await said(page, "First");
  await page.goForward();
  await expect(composer(page)).toBeVisible();
  await expect(page.getByText("You said:")).toHaveCount(0);
});

test("a new chat asked for while the chats load stays, and not the one that the address names", async ({ page, browser }) => {
  const user = newUser();
  const code = await setUp(page, user);
  const first = await startChat(page, "First");
  // It has nothing of the chats yet. One that has would show them at once.
  const other = await newDevice(browser);
  await other.goto(first);
  await other.getByRole("button", { name: "Continue with RedPill" }).click();
  await agree(other, user);
  const quicken = await standIn(other, "**/ohttp-gateway", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await route.continue();
  });
  await unlock(other, code, false);
  const loading = other.getByRole("status", { name: "Loading your chats" });
  const notNow = other.getByRole("button", { name: "Not now" });
  await expect(loading.or(notNow)).toBeVisible({ timeout: 20_000 });
  if (await notNow.isVisible()) await notNow.click();
  await expect(loading).toBeVisible({ timeout: 20_000 });
  await other.getByRole("button", { name: "New chat" }).click();
  quicken();
  await expect(chatRow(other, "A title from the model")).toBeVisible();
  await expect(other).toHaveURL("/");
  await expect(other.getByText("You said: First")).toHaveCount(0);
});

test("back to a chat that is gone gives a new one, and forward still goes on", async ({ page }) => {
  await setUp(page, newUser());
  await startChat(page, "First");
  await page.getByRole("button", { name: "New chat" }).click();
  const second = await startChat(page, "Second");
  const rows = page.getByRole("navigation").getByRole("button", { name: /^Options for/ });
  await expect(rows).toHaveCount(2);
  const tops = await rows.evaluateAll((all) => all.map((one) => one.getBoundingClientRect().top));
  await rows.nth(tops.indexOf(Math.max(...tops))).click();
  await page.getByRole("menuitem", { name: "Move to the bin" }).click();
  await expect(rows).toHaveCount(1);
  await page.getByRole("button", { name: /^Account: / }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await page.getByRole("tab", { name: "Data", exact: true }).click();
  await page.getByRole("button", { name: "Open: Bin" }).click();
  await page.getByRole("button", { name: /^Delete .* for good$/ }).click();
  await page.getByRole("button", { name: "Delete now" }).click();
  await expect(page.getByRole("button", { name: /^Delete .* for good$/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Settings" }).last()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page).toHaveURL(second);

  await page.goBack();
  await expect(page.getByText(NOT_HERE).last()).toBeVisible();
  await expect(page).toHaveURL("/");
  await page.goForward();
  await said(page, "Second");
  await expect(page).toHaveURL(second);
});

test("on a phone a chat chosen or put away in the side menu changes the address too", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setUp(page, newUser());
  const first = await startChat(page, "First");
  await page.getByRole("button", { name: "New chat" }).click();
  const second = await startChat(page, "Second");
  const openMenu = () => page.getByRole("button", { name: /^Open sidebar/ }).click();

  await openMenu();
  await (await row(page, /^A title from the model/, 1)).click({ force: true });
  await said(page, "First");
  await expect(page).toHaveURL(first);
  await page.goBack();
  await said(page, "Second");
  await expect(page).toHaveURL(second);

  await openMenu();
  await (await row(page, /^Options for/, 0)).click();
  await page.getByRole("menuitem", { name: "Archive" }).click();
  await expect(page.getByRole("menuitem")).toHaveCount(0);
  await page.goBack();
  await expect(page.getByRole("dialog", { name: "Chats" })).toHaveCount(0);
  await expect(page).toHaveURL("/");
  await expect(page.getByText("You said:")).toHaveCount(0);
  await expect(page.getByText(NOT_HERE)).toHaveCount(0);
});

test("an address opens its chat after signing in, and in another account none", async ({ page, browser }) => {
  const user = newUser();
  const code = await setUp(page, user);
  const address = await startChat(page, "First");
  const signInAt = async (other, who) => {
    await other.goto(address);
    await other.getByRole("button", { name: "Continue with RedPill" }).click();
    await agree(other, who);
  };

  const device = await newDevice(browser);
  await signInAt(device, user);
  await unlock(device, code);
  await said(device, "First");
  await expect(device).toHaveURL(address);
  // The answer of the sign-in and a chat in one address, which alone names it now.
  await device.getByRole("button", { name: "New chat" }).click();
  await expect(device).toHaveURL("/");
  await device.getByRole("button", { name: `Account: ${user}` }).click();
  await device.getByText("Switch account").click();
  await device.getByRole("button", { name: "Continue with RedPill" }).click();
  await device.getByLabel("User", { exact: true }).fill(user);
  await device.locator("form").evaluate((form, chat) => { form.action += `#${chat}`; }, new URL(address).hash.slice(1));
  const back = device.waitForRequest((request) => request.isNavigationRequest() && request.url().startsWith("http://localhost:8123/?"));
  await device.getByRole("button", { name: "Agree" }).click();
  expect(new URL((await back).url()).searchParams.has("code")).toBe(true);
  await said(device, "First");
  await expect(device).toHaveURL(address);
  // Another account did not ask for the chat that was open.
  await device.getByRole("button", { name: `Account: ${user}` }).click();
  await device.getByText("Switch account").click();
  await device.getByRole("button", { name: "Continue with RedPill" }).click();
  await agree(device, newUser());
  await firstChats(device);
  await expect(device).toHaveURL("/");
  // It would come once the chats are read.
  await device.waitForTimeout(1_500);
  await expect(device.getByText(NOT_HERE)).toHaveCount(0);
  await device.context().close();

  const stranger = await newDevice(browser);
  await signInAt(stranger, newUser());
  await firstChats(stranger);
  await expect(stranger.getByText(NOT_HERE).last()).toBeVisible();
  await expect(stranger).toHaveURL("/");
  await stranger.context().close();
});

test("the network sees neither the message nor the sign-in key", async ({ page }) => {
  const seen = [];
  page.on("request", (request) => { if (request.url().startsWith(addresses[0].replace(/:\d+$/, ""))) seen.push(request); });
  const user = newUser();
  await setUp(page, user);
  await send(page, "A very private sentence");
  await expect(reply(page, "Encrypted")).toBeVisible();
  const toService = seen.filter((request) => /instances|ohttp/.test(request.url()));
  expect(toService.length).toBeGreaterThan(5);
  // Nor how long either is, or what is asked for.
  expect(new Set(toService.filter((request) => request.method() === "POST").map((request) => request.postDataBuffer().length)).size).toBe(1);
  for (const request of toService) {
    const sent = `${request.url()} ${JSON.stringify(await request.allHeaders())} ${request.postDataBuffer()?.toString("latin1") ?? ""}`;
    for (const secret of ["private sentence", user, "x-access-secret", "/v1/runs", "/v1/vault"]) expect(sent).not.toContain(secret);
  }
});

test("the network sees no word of an answer", async ({ page, context }) => {
  const answers = [];
  const written = async (request) => {
    const answer = await request.response();
    const [headers, body] = await Promise.all([answer.allHeaders(), answer.body()]);
    return `${request.method()} ${request.url()}\n${JSON.stringify(headers)}\n${body.toString("latin1")}`;
  };
  const note = (request) => { if (addresses.includes(new URL(request.url()).origin)) answers.push(written(request)); };
  context.on("requestfinished", note);
  await setUp(page, newUser());
  await send(page, "About a pelican");
  await expect(page.getByText("You said: About a pelican")).toBeVisible();
  await expect(reply(page, "Encrypted")).toBeVisible();
  // Once more, as it was stored. In another tab, as a page that is left takes its answers along.
  const second = await context.newPage();
  await second.goto(page.url());
  await expect(second.getByText("You said: About a pelican")).toBeVisible();
  await expect(encrypted(second)).toBeVisible();
  // An answer that comes later could not be read to its end before the test is over.
  context.off("requestfinished", note);
  const seen = await Promise.all(answers);
  expect(seen.filter((one) => one.startsWith("POST")).length).toBeGreaterThan(5);
  for (const words of ["You said", "pelican", "A title from the model"]) expect(findIn(seen, words)).toEqual([]);
});

test("a reply goes on while the page is closed, and another device follows it on the other instance", async ({ page, browser }) => {
  const user = newUser();
  const code = await setUp(page, user);
  await send(page, "Hello");
  await expect(reply(page, "Encrypted")).toBeVisible();
  const other = await newDevice(browser);
  await signIn(other, user);
  await unlock(other, code);
  await expect(encrypted(other)).toBeVisible();

  await useModel(page, "Slow");
  await send(page, "Count");
  await expect(page.getByText(/\bn3\b/).first()).toBeVisible();
  const context = page.context();
  await page.close();

  // One of the two instances holds the run. The other says so.
  for (const which of [0, 1]) {
    await other.route("**/v1/instances", async (route) => {
      const { instances } = await (await route.fetch()).json();
      await route.fulfill({ json: { instances: [instances[which]] }, headers: { "access-control-allow-origin": "*" } });
    });
    await other.reload();
    await other.getByRole("button", { name: "A title from the model" }).first().click({ force: true });
    await expect(other.getByRole("button", { name: "Stop the reply" })).toBeVisible();
    // Leaving while a proof is read would make the verifier try another address. The
    // instance with the run has a proof of its own, which is read before text comes from it.
    await expect(encrypted(other)).toBeVisible();
    const written = async () => (await other.getByTestId("transcript").textContent()).match(/\bn\d+/g)?.length ?? 0;
    const stored = await written();
    await expect.poll(written).toBeGreaterThan(stored);
  }
  await expect(other.getByText(/\bn1 n2 .* n60\b/)).toBeVisible({ timeout: 40_000 });
  await expect(reply(other, "Encrypted")).toHaveCount(2);

  const back = await context.newPage();
  await back.goto("/");
  await back.getByRole("button", { name: "A title from the model" }).first().click({ force: true });
  await expect(back.getByText(/\bn1 n2 .* n60\b/)).toBeVisible({ timeout: 40_000 });
  await expect(reply(back, "Encrypted")).toHaveCount(2);
});

test("the button to the end of a chat comes far from it, and goes close to it", async ({ page }) => {
  await setUp(page, newUser());
  await send(page, "A line.\n\n".repeat(60));
  await expect(reply(page, "Encrypted")).toBeVisible();
  const transcript = page.getByTestId("transcript");
  for (const [away, shown] of [[0, 0], [100, 0], [250, 1], [100, 1], [50, 0]]) {
    await transcript.evaluate((list, left) => { list.scrollTop = list.scrollHeight - list.clientHeight - left; }, away);
    // It would come or go with the next events of the page.
    await page.waitForTimeout(300);
    await expect(page.getByRole("button", { name: "Go to the latest message" })).toHaveCount(shown);
  }
});

test("a reply flows in, is followed evenly, and is there at once when it is opened again", async ({ browser }) => {
  const context = await browser.newContext({ reducedMotion: "no-preference", viewport: { width: 1200, height: 500 } });
  watch(context);
  const page = await context.newPage();
  await setUp(page, newUser());
  await useModel(page, "Writer");
  await page.evaluate(() => {
    window.seen = [];
    window.drawn = 0;
    const look = () => {
      const list = document.querySelector('[data-testid="transcript"]');
      const { text, top } = window.seen.at(-1) ?? {};
      if (document.querySelector('[aria-label="Stop the reply"]')) window.drawn++;
      if (list && (list.textContent !== text || list.scrollTop !== top)) window.seen.push({ text: list.textContent, top: list.scrollTop, height: list.scrollHeight });
      requestAnimationFrame(look);
    };
    look();
  });
  // Six seconds, in 60 pieces.
  await send(page, "1800 characters, 300 a second");
  await page.getByRole("button", { name: "Go to the latest message" }).click();
  await expect(reply(page, "Encrypted")).toBeVisible({ timeout: 20_000 });
  const { seen, drawn } = await page.evaluate(() => ({ seen: window.seen, drawn: window.drawn }));
  const steps = (values) => values.slice(1).map((value, index) => value - values[index]).filter((step) => step > 0);
  const texts = new Set(seen.map(({ text }) => text)).size;
  const moves = steps(seen.map(({ top }) => top)).length;
  const lines = steps(seen.map(({ height }) => height)).length;
  // By the frames that a busy machine draws: most have new text, and the page takes more steps than there are new lines.
  expect(drawn).toBeGreaterThan(30);
  expect(texts).toBeGreaterThan(drawn / 2);
  expect(moves).toBeGreaterThan(Math.min(lines, drawn / 6));
  // Half an emoji, or one without its skin tone.
  expect(seen.filter(({ text }) => /[\ud800-\udbff](?![\udc00-\udfff])|👩(?!🏽‍✈️)/.test(text))).toEqual([]);

  // Whoever scrolls back is let go.
  const latest = page.getByRole("button", { name: "Go to the latest message" });
  const transcript = page.getByTestId("transcript");
  await send(page, "6000 characters, 300 a second");
  const chapters = async () => (await transcript.textContent()).split("How the harbour works").length - 1;
  const earlier = await chapters();
  await expect.poll(chapters).toBeGreaterThan(earlier);
  await latest.click();
  await expect(latest).toHaveCount(0);
  const top = () => transcript.evaluate((list) => list.scrollTop);
  const before = await top();
  await expect.poll(top).toBeGreaterThan(before + 60);
  await transcript.hover();
  await page.mouse.wheel(0, -300);
  await expect(latest).toBeVisible();
  // Some browsers take a moment for the way of a wheel.
  let left;
  await expect.poll(async () => { const last = left; left = await top(); return left === last; }).toBe(true);
  const { length } = await transcript.textContent();
  await expect.poll(async () => (await transcript.textContent()).length).toBeGreaterThan(length + 700);
  expect(await top()).toBe(left);

  // Opened again while it is written, it does not play from its start.
  await page.reload();
  const first = await page.waitForFunction(() => {
    const text = document.querySelector('[data-testid="transcript"]')?.textContent ?? "";
    return text.split("How the harbour works").length > 2 && text.length;
  }, undefined, { polling: "raf" });
  // The blocks further down are drawn a moment later.
  expect(await first.jsonValue()).toBeGreaterThan(seen.at(-1).text.length + 1000);
  await expect(page.getByRole("button", { name: "Stop the reply" })).toBeVisible();
  await context.close();
});

test("long code at the end of a reply stays whole in front of the reader, and is folded when the chat is opened again", async ({ page }) => {
  await setUp(page, newUser());
  await send(page, `Code\n\`\`\`\n${Array.from({ length: 60 }, (_, n) => `line ${n + 1}`).join("\n")}\n\`\`\`\nThat is all.`);
  await expect(reply(page, "Encrypted")).toBeVisible();
  const all = page.getByRole("button", { name: "Show all 60 lines" });
  // The text is still on its way to the screen when the reply ends.
  await page.waitForTimeout(1000);
  await expect(page.getByText("That is all.").last()).toBeVisible();
  await expect(all).toHaveCount(0);
  await page.reload();
  await expect(all).toBeVisible();
});

test("code has its colors as soon as it is whole, and not from NSH, which would hold the page", async ({ page }) => {
  const loaded = [];
  page.on("request", (request) => loaded.push(request.url().split("/").at(-1)));
  await setUp(page, newUser());
  await useModel(page, "Writer");
  // A word with a color is an element of its own.
  const colored = page.getByTestId("transcript").getByText("export", { exact: true });
  await send(page, "4000 characters, 400 a second");
  // The next one may be there before the test looks again.
  await expect(colored).not.toHaveCount(0);
  await expect(page.getByRole("button", { name: "Stop the reply" })).toBeVisible();
  // With its own rules NSH would take a second of the page's time.
  expect(loaded.filter((file) => file.startsWith("nsh-syntaxes"))).toEqual([]);
});

test("code whose colors take too long stays plain, also when the chat is opened again, in the preview and in a shared copy", async ({ page, browser }) => {
  // Twice 16 seconds go by before the two that are too slow have been stopped.
  test.slow();
  await setUp(page, newUser());
  await useModel(page, "Echo");
  const slow = "function a() {\n  return 1\n  /* b */\n}\nc = 1 /* d */";
  const codes = [
    ["js", "const a = 1; /* b */"], ["js", slow], ["js&#133;x", slow], ["html", `<!doctype html>\n<title>Sum</title>\n<script>\n${slow}\n</script>\n</html>`],
    ["markdown", `~~~js\n${slow}\n~~~`], ...Array.from({ length: 10 }, (_, index) => ["mjs", `a${index} = 1 /* b */`]), ["ts", "const z = 1;"],
  ];
  await send(page, `These:\n\n${codes.map(([language, code]) => `\`\`\`\`${language} title="a"\n${code}\n\`\`\`\``).join("\n\n")}\n\nThe end`);
  const blocksOf = async (page, count) => {
    const blocks = page.getByTestId(/^code(-colored)?$/);
    await expect(blocks).toHaveCount(count);
    await expect(page.getByText("The end").last()).toBeVisible({ timeout: 1000 });
    return blocks;
  };
  const isColored = async (page, count) => {
    const blocks = await blocksOf(page, count);
    // Two are stopped and the others like them not tried, so the last one has its colors soon.
    await expect(blocks.last()).toHaveAttribute("data-testid", "code-colored", { timeout: 40_000 });
    await expect(blocks.first()).toHaveAttribute("data-testid", "code-colored");
    await expect(page.getByTestId("code-colored")).toHaveCount(2);
    await expect(page.getByText("The end").last()).toBeVisible({ timeout: 1000 });
  };
  // The web page stands as a card in place of its code.
  await isColored(page, codes.length - 1);
  await page.reload();
  await blocksOf(page, codes.length - 1);
  const reader = await newDevice(browser);
  await reader.goto(await shareChat(page));
  // The reply starts below the window, where a list hides it.
  await reader.getByTestId("shared").hover();
  await reader.mouse.wheel(0, 10_000);
  await isColored(reader, codes.length);
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await page.getByRole("button", { name: "Open Sum" }).last().click();
  await page.getByRole("radio", { name: "Source" }).click();
  await expect(page.getByRole("region", { name: "Preview: Sum" })).toContainText("return 1");
});

for (const [key, before] of [["PageUp", "the focus on the text"], ["Home", "the focus on the text"], ["Shift+Space", "the focus on the text"], ["PageUp", "a click into the text"], ["PageUp", "nothing but the button that follows it"]]) {
  test(`${key} leaves a reply that is followed, after ${before}`, async ({ browser }) => {
    const context = await browser.newContext({ reducedMotion: "no-preference", viewport: { width: 1200, height: 500 } });
    watch(context);
    const page = await context.newPage();
    await setUp(page, newUser());
    await useModel(page, "Writer");
    await send(page, "4000 characters, 300 a second");
    const latest = page.getByRole("button", { name: "Go to the latest message" });
    const transcript = page.getByTestId("transcript");
    const toEnd = () => transcript.evaluate((list) => list.scrollHeight - list.clientHeight - list.scrollTop);
    await latest.click();
    // Far enough down that a page back is away from the end.
    await expect.poll(() => transcript.evaluate((list) => list.scrollTop)).toBeGreaterThan(500);
    if (before === "the focus on the text") await transcript.focus();
    if (before === "a click into the text") await page.mouse.click(700, 200);
    await page.keyboard.press(key);
    await expect(latest).toBeVisible();
    await page.waitForTimeout(500);
    // A reply that is still followed stays at its end.
    await expect.poll(toEnd).toBeGreaterThan(200);
    await context.close();
  });
}

test("a new question goes to the other instance while one is drained for an update", async ({ page, request }) => {
  await setUp(page, newUser());
  const sealed = page.waitForRequest((sent) => sent.method() === "POST" && sent.url().includes("ohttp"));
  await send(page, "Hello");
  await expect(reply(page, "Encrypted")).toBeVisible();
  const { origin } = new URL((await sealed).url());
  const accepts = (value) => expect.poll(async () => (await (await request.get(`${origin}/v1/instances`)).json()).instances.find(({ url }) => url === origin).accepting, { timeout: 20_000 }).toBe(value);
  await alone(async () => {
    expect((await request.put(operator, { data: origin })).ok()).toBe(true);
    try {
      await accepts(false);
      await send(page, "Again");
      await expect(reply(page, "Encrypted")).toHaveCount(2);
    } finally {
      await request.delete(operator, { data: origin });
      await accepts(true);
    }
  });
});

for (const [which, how] of [[0, "hangs"], [1, "is refused"]]) {
  test(`a fresh page opens and works while the connection to instance ${which} ${how}`, async ({ page, browser }) => {
    const user = newUser();
    const code = await setUp(page, user);
    await send(page, "Before");
    await expect(reply(page, "Encrypted")).toBeVisible();
    // What a restart looks like from outside.
    const other = await newDevice(browser);
    await other.route(`${addresses[which]}/**`, (route) => which ? route.abort("connectionrefused") : undefined);
    // The app waits 5 s for the one that hangs before it asks the other.
    if (which === 0) other.setDefaultTimeout(30_000);
    await signIn(other, user);
    await unlock(other, code);
    await expect(encrypted(other)).toBeVisible();
    await other.getByRole("button", { name: "A title from the model" }).first().click({ force: true });
    await alone(async () => {
      await send(other, "Meanwhile");
      await expect(other.getByText("You said: Meanwhile")).toBeVisible();
    });
    await other.reload();
    await expect(other.getByText("You said: Meanwhile")).toBeVisible();
    await expect(encrypted(other)).toBeVisible();
  });
}

test("a request whose connection hangs goes out once more", async ({ page }) => {
  await setUp(page, newUser());
  await send(page, "Before");
  await expect(reply(page, "Encrypted")).toBeVisible();
  let hung = 0;
  const work = await standIn(page, "**/.well-known/ohttp-gateway", () => { hung++; });
  await send(page, "Did it arrive?");
  await expect.poll(() => hung).toBeGreaterThan(0);
  await page.waitForTimeout(1_000);
  work();
  await expect(page.getByText("You said: Did it arrive?")).toBeVisible({ timeout: 25_000 });
});

test("a part of the app that did not load once is loaded by the next try, without a reload", async ({ page }) => {
  const back = await standIn(page, /\/records\.\w+\.js/, gone);
  await setUp(page, newUser());
  await send(page, "Bread");
  await expect(partMissing(page)).toBeVisible();
  back();
  await page.evaluate(() => { window.notReloaded = true; });
  await page.getByRole("button", { name: "Try again" }).click();
  await said(page, "Bread");
  await expect(partMissing(page)).toHaveCount(0);
  expect(await page.evaluate(() => window.notReloaded)).toBe(true);
});

test("a part of the app that stays away is named with the reload that helps, which keeps the message", async ({ page }) => {
  const back = await standIn(page, /\/records\.\w+\.js/, gone);
  await setUp(page, newUser());
  await send(page, "Bread");
  await expect(partMissing(page)).toBeVisible();
  const again = page.waitForRequest(/\/records\.\w+\.js/);
  await page.getByRole("button", { name: "Try again" }).click();
  await again;
  await expect(partMissing(page)).toBeVisible();
  back();
  await page.reload();
  await expect(encrypted(page)).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toHaveValue("Bread");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await said(page, "Bread");
});

test("the new wording of a message that never arrived comes back after a reload, and not the first one", async ({ page }) => {
  const back = await standIn(page, /\/records\.\w+\.js/, gone);
  await setUp(page, newUser());
  await attachNotes(page);
  await send(page, "Bread");
  await expect(partMissing(page)).toBeVisible();
  await editMessage(page, "Bread", "Rolls");
  await expect(partMissing(page)).toBeVisible();
  back();
  await page.reload();
  await expect(encrypted(page)).toBeVisible();
  await expect(composer(page)).toHaveValue("Rolls");
  await expect(page.getByRole("button", { name: "Remove notes.txt" })).toBeVisible();
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await answered(page, "Rolls");
});

test("an edit in the middle of a chat that never arrived comes back in its place, and goes only when it is sent again", async ({ page }) => {
  await setUp(page, newUser());
  await attachNotes(page);
  await send(page, "Bread");
  await answered(page, "Bread");
  // So long that the edit is far out of view at the end.
  await send(page, "Butter\n".repeat(80));
  await said(page, "Butter");
  const connect = await cutOff(page);
  await page.getByText("You said: Butter").hover();
  await page.mouse.wheel(0, -50_000);
  await editMessage(page, "Bread", "Rolls");
  await expect(page.getByRole("heading", { name: "You: Rolls", exact: true })).toBeVisible();
  const edited = page.getByRole("textbox", { name: "Edit message" });
  // Also after a second time, while nothing was done about it.
  for (let times = 0; times < 2; times++) {
    await page.reload();
    await expect(edited).toHaveValue("Rolls");
    await expect(edited).toBeInViewport();
    await expect(composer(page)).toHaveValue("");
    await expect(page.getByRole("button", { name: "Open notes.txt" })).toBeVisible();
    await expect(page.getByRole("heading", { name: /^You: Butter/ })).toBeVisible();
  }
  connect();
  await page.reload();
  await expect(encrypted(page)).toBeVisible();
  await expect(edited).toHaveValue("Rolls");
  await expect(page.getByRole("heading", { name: "You: Rolls" })).toHaveCount(0);
  await edited.press("Enter");
  await answered(page, "Rolls");
  await expect(page.getByRole("heading", { name: /^You: Butter/ })).toHaveCount(0);
  await page.reload();
  await answered(page, "Rolls");
  await expect(page.getByRole("button", { name: "Open notes.txt" })).toBeVisible();
  await expect(edited).toHaveCount(0);
});

test("what never arrived and is deleted without a connection is gone, also after a reload and in another tab", async ({ page }) => {
  await setUp(page, newUser());
  await send(page, "Bread");
  await said(page, "Bread");
  await expect(chatRow(page, "A title from the model")).toBeVisible();
  const other = await page.context().newPage();
  const openThere = async () => {
    await other.goto("/");
    await chatRow(other, "(A title from the model|Bread)").click({ force: true });
    await expect(other.getByText("You said: Bread")).toBeVisible();
  };
  const edited = other.getByRole("textbox", { name: "Edit message" });
  const rolls = page.getByRole("heading", { name: "You: Rolls", exact: true });

  // Refused, so that there is nothing left to stop before it can be deleted.
  await page.context().route("**/ohttp-gateway", (route) => route.request().method() === "POST"
    ? route.fulfill({ status: 413, headers: { "access-control-allow-origin": "*" } }) : route.continue());
  await editMessage(page, "Bread", "Rolls");
  await expect(rolls).toBeVisible();
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  await cutOff(page);
  await openThere();
  await expect(edited).toHaveValue("Rolls");
  await rolls.hover();
  await page.getByRole("button", { name: "More actions" }).first().click();
  await page.getByRole("menuitem", { name: "Delete…" }).click();
  await page.getByRole("button", { name: /^Delete this and everything after/ }).click();
  await expect(rolls).toHaveCount(0);
  await expect(edited).toHaveCount(0);

  await page.reload();
  await expect(page.getByText("You said: Bread")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Edit message" })).toHaveCount(0);
  await openThere();
  await expect(edited).toHaveCount(0);
});

test("an open page sends its first message although an update took the old files away", async ({ page }) => {
  await setUp(page, newUser());
  await expect(encrypted(page)).toBeVisible();
  await page.route(/\.js$|\.wasm$/, gone);
  await startChat(page, "Bread");
});

test("a missing file of the PDF reader or the preview is named as that, and is there with the next try", async ({ page }) => {
  const back = [await standIn(page, /pdf-thread/, gone), await standIn(page, /preview\/frame/, gone)];
  await setUp(page, newUser());
  const pdf = Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents 4 0 R/Resources<</Font<</F 5 0 R>>>>>>endobj\n4 0 obj<</Length 36>>stream\nBT /F 12 Tf 20 100 Td (Contract) Tj ET\nendstream endobj\n5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>");
  const add = async () => {
    await page.getByRole("button", { name: "Add", exact: true }).click();
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("menuitem", { name: "Add files" }).click();
    await (await chooser).setFiles({ name: "contract.pdf", mimeType: "application/pdf", buffer: pdf });
  };
  await add();
  await expect(page.getByText("contract.pdf could not be read, because a part of the app did not load.").first()).toBeVisible();
  back[0]();
  await add();
  await expect(page.getByRole("button", { name: "Remove contract.pdf" })).toBeVisible();
  await expect(page.getByText("Reading…").filter({ visible: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Remove contract.pdf" }).click();

  await send(page, `An offer\n\`\`\`html\n<!doctype html>\n<title>Offer</title>\n<h1>Our offer</h1>\n<p>One</p>\n</html>\n\`\`\``);
  await page.getByRole("button", { name: /^Open Offer/ }).click();
  await expect(page.getByText("The preview did not load.")).toBeVisible();
  back[1]();
  await page.getByRole("button", { name: "Close the preview" }).click();
  await page.getByRole("button", { name: /^Open Offer/ }).click();
  await expect(page.frameLocator("iframe[src]").frameLocator("iframe").getByText("Our offer")).toBeVisible();
});

test("a browser keeps only what is named after its content, and never the answer for what is missing", async ({ request }) => {
  const kept = async (address) => /immutable/.test((await request.get(address)).headers()["cache-control"]);
  for (const [folder, site] of [[".nsh/run/web/Phala", "http://localhost:8123"], [".nsh/run/share/site", SHARE_PAGE]]) {
    const files = (await readdir(folder, { recursive: true, withFileTypes: true })).filter((file) => file.isFile() && !/\.(br|gz)$/.test(file.name))
      .map((file) => path.relative(folder, path.join(file.parentPath, file.name)));
    for (const file of files) expect([file, await kept(new URL(file, site).href)]).toEqual([file, /\.[0-9a-f]{10}[./]/.test(file) && !/\/preview\/|^browser.*\.txt$/.test(file)]);
    // The last one is asked for at every start, to learn that the list has no newer keys.
    for (const file of ["app.0123456789.js", "assets/gone.0123456789.svg", "list/metadata/2.root.json"]) {
      const answer = await request.get(new URL(file, site).href);
      expect([answer.status(), answer.headers()["cache-control"]]).toEqual([404, "no-store"]);
    }
  }
});

test("the build says what its server has to send", async ({ page }) => {
  const headers = (await page.goto("/")).headers();
  expect(headers["content-security-policy"]).toContain("default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self';");
  expect(headers["content-security-policy"]).toContain("frame-ancestors 'none'");
  expect(headers["permissions-policy"]).toContain("camera=()");
  // Files of the app are framed for previews. The page for shared chats frames nothing.
  expect(headers["content-security-policy"]).toContain("frame-src 'self' blob:;");
  expect((await page.request.get(SHARE_PAGE)).headers()["content-security-policy"]).toContain("frame-src 'none';");
  const list = await page.request.get("/list/metadata/timestamp.json");
  expect(list.headers()["cache-control"]).toBe("no-store");
  // The check of the hardware runs in a worker. Only a file of the app can be one, whatever scripts may do.
  expect(headers["content-security-policy"]).toContain("worker-src 'self';");
  expect(errors).toEqual([]);
  const ran = await page.evaluate((elsewhere) => Promise.all([
    URL.createObjectURL(new Blob(["postMessage(1)"], { type: "text/javascript" })), "data:text/javascript,postMessage(1)", elsewhere,
  ].map((address) => new Promise((resolve) => {
    try {
      const worker = new Worker(address, { type: "module" });
      worker.onmessage = () => resolve("ran");
      worker.onerror = () => resolve("refused");
    } catch {
      resolve("refused");
    }
  }))), new URL("/worker.js", SHARE_PAGE).href);
  expect(ran).toEqual(["refused", "refused", "refused"]);
  errors.length = 0;
});

test("a lost connection does not stop the reply, Stop does", async ({ page }) => {
  await setUp(page, newUser());
  await useModel(page, "Slow");
  await send(page, "Count");
  await expect(page.getByText(/\bn3\b/).first()).toBeVisible();
  await page.context().setOffline(true);
  await page.waitForTimeout(1000);
  await page.context().setOffline(false);
  await expect(page.getByText(/\bn1 n2 .* n60\b/)).toBeVisible({ timeout: 40_000 });

  await send(page, "Again");
  await expect(page.getByText(/\bn3\b/).nth(1)).toBeVisible();
  await page.getByRole("button", { name: "Stop the reply" }).click();
  const stopped = page.getByTestId("transcript").getByText("You stopped this reply.");
  await expect(stopped).toBeVisible();
  await page.reload();
  await expect(stopped).toBeVisible();
  await expect(page.getByText(/\bn60\b/)).toHaveCount(1);
});

test("a stop without a connection is said to wait for it, also after a reload, and what is written after it goes once the reply has stopped", async ({ page }) => {
  await setUp(page, newUser());
  await useModel(page, "Slow");
  await send(page, "Count");
  await expect(page.getByText(/\bn3\b/).first()).toBeVisible();
  const connect = await cutOff(page);
  await page.getByRole("button", { name: "Stop the reply" }).click();
  const waits = page.getByText("This reply will stop once the connection is back. It may go on until then.");
  const stopped = page.getByTestId("transcript").getByText("You stopped this reply.");
  await expect(waits).toBeVisible();
  await page.reload();
  await expect(waits).toBeVisible();
  await expect(stopped).toHaveCount(0);
  // The service may have the message, so it can be deleted only once the reply has stopped.
  await page.getByRole("heading", { name: "You: Count" }).hover();
  await page.getByRole("button", { name: "More actions" }).first().click();
  await expect(page.getByRole("menuitem", { name: "Delete…" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await composer(page).fill("Afterwards");
  await page.getByRole("button", { name: "Add to the queue", exact: true }).click();
  await expect(page.getByRole("group", { name: "Queued messages" }).getByText("Afterwards")).toBeVisible();
  connect();
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(stopped).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("heading", { name: "You: Afterwards" })).toBeVisible();
  await expect(waits).toHaveCount(0);
});

test("a receipt with a wrong signature is told, and so are a missing one and missing credit", async ({ page }) => {
  await setUp(page, newUser());
  await useModel(page, "Forged receipt");
  await send(page, "Hello");
  await expect(reply(page, "Not verified")).toBeVisible();
  await useModel(page, "No receipt");
  await send(page, "Hello");
  await expect(reply(page, "Not proven")).toBeVisible();
  // The service offers only models that the gateway holds to its list of releases.
  await page.getByRole("button", { name: /^Model: / }).click();
  await expect(page.getByRole("option", { name: "Echo" })).toBeVisible();
  await expect(page.getByRole("option", { name: "Any machine" })).toHaveCount(0);
  await page.getByRole("option", { name: "No credit" }).click();
  await send(page, "Hello again");
  await expect(page.getByText("Your credit or plan allowance is used up.")).toBeVisible();
});

test("without the code there are only new chats, and the old ones stay", async ({ page, browser }) => {
  const user = newUser();
  const code = await setUp(page, user);
  await send(page, "The old chat");
  await expect(reply(page, "Encrypted")).toBeVisible();

  const other = await newDevice(browser);
  await signIn(other, user);
  await other.getByRole("textbox", { name: "Recovery code" }).fill(code.replace(/^.{5}/, "00000"));
  await other.getByRole("button", { name: "Unlock" }).click();
  await expect(other.getByText("This code opens none of your chats. Check it and try again.")).toBeVisible();
  await startNewChats(other);
  // Without passkeys the code comes at once.
  if (browser.browserType().name() !== "webkit") await withCode(other).click();
  await other.getByRole("button", { name: CODE_KEPT }).click();
  await declinePasskey(other);
  await expect(encrypted(other)).toBeVisible();
  await expect(other.getByText("The old chat")).toHaveCount(0);

  await page.reload();
  await expect(page.getByText("You said: The old chat")).toBeVisible();
});

test("chats start with a passkey alone, and the code saved afterwards opens them too", async ({ page, browser, browserName }) => {
  test.skip(browserName !== "chromium", "Only Chromium has a passkey device for tests.");
  const user = newUser();
  await addPasskeyDevice(page);
  await signIn(page, user);
  await page.getByRole("button", { name: "Continue with Face ID, fingerprint or passkey" }).click();
  const code = await recoveryCode(page);
  await page.getByRole("button", { name: CODE_KEPT }).click();
  await send(page, "No code first");
  await expect(reply(page, "Encrypted")).toBeVisible();
  const other = await newDevice(browser);
  await signIn(other, user);
  await unlock(other, code);
  await other.getByRole("button", { name: "A title from the model" }).first().click({ force: true });
  await expect(other.getByText("You said: No code first")).toBeVisible();
});

test("the settings go on after a new recovery code, with another account and after signing in again", async ({ page }) => {
  const [first, second] = [newUser(), newUser()];
  const settings = async (user, part) => {
    await page.getByRole("button", { name: `Account: ${user}` }).click();
    await page.getByRole("menuitem", { name: "Settings" }).click();
    await page.getByRole("tab", { name: part, exact: true }).click();
  };
  const instructions = page.getByRole("textbox", { name: "Custom instructions" });
  await setUp(page, first);
  await settings(first, "Chat");
  await instructions.fill("Of the first account");
  await page.getByRole("tab", { name: "Account", exact: true }).click();
  await page.getByRole("button", { name: "Replace", exact: true }).click();
  await page.getByRole("button", { name: "Make a new code" }).click();
  await recoveryCode(page);
  await page.getByRole("button", { name: CODE_KEPT }).click();
  await expect(page.getByRole("button", { name: CODE_KEPT })).toHaveCount(0);
  await declinePasskey(page);
  await settings(first, "Chat");
  await expect(instructions).toHaveValue("Of the first account");
  await closeSheet(page);

  await page.getByRole("button", { name: `Account: ${first}` }).click();
  await page.getByText("Switch account").click();
  await page.getByRole("button", { name: "Continue with RedPill" }).click();
  await agree(page, second);
  const code = await firstChats(page);
  await settings(second, "Chat");
  await expect(instructions).toHaveValue("");
  await instructions.fill("Of the second account");
  await closeSheet(page);

  await askToSignOut(page, second);
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await page.getByRole("button", { name: "Continue with RedPill" }).click();
  await agree(page, second);
  await unlock(page, code);
  await settings(second, "Chat");
  await expect(instructions).toHaveValue("Of the second account");
});

test("a new recovery code takes the place of the old one", async ({ page, browser }) => {
  const user = newUser();
  const old = await setUp(page, user);
  await send(page, "Before");
  await expect(reply(page, "Encrypted")).toBeVisible();
  const before = await newDevice(browser);
  await signIn(before, user);
  await unlock(before, old);
  await before.getByRole("button", { name: "A title from the model" }).first().click({ force: true });
  await expect(before.getByText("You said: Before")).toBeVisible();
  await page.getByRole("button", { name: `Account: ${user}` }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await page.getByRole("tab", { name: "Account", exact: true }).click();
  await page.getByRole("button", { name: "Replace", exact: true }).click();
  await page.getByRole("button", { name: "Make a new code" }).click();
  const code = await recoveryCode(page);
  expect(code).not.toBe(old);
  await page.getByRole("button", { name: CODE_KEPT }).click();
  await expect(page.getByRole("button", { name: CODE_KEPT })).toHaveCount(0);
  // The earlier passkeys are gone too, so there is an offer to add one.
  await declinePasskey(page);
  await expect(page.getByText("You said: Before")).toBeVisible();
  await send(page, "After");
  await expect(reply(page, "Encrypted")).toHaveCount(2);

  // A device with the old key says why it asks for the new code, also after a reload.
  await expect(before.getByText(/A new recovery code was made/)).toBeVisible();
  await before.reload();
  await expect(before.getByText(/A new recovery code was made/)).toBeVisible();
  // It can still read its own copy, and gets nothing new.
  await before.getByRole("button", { name: "Read the copy on this device" }).click();
  await before.getByRole("button", { name: "A title from the model" }).first().click({ force: true });
  await expect(before.getByText("You said: Before")).toBeVisible();
  await expect(before.getByText("You are reading the copy on this device.")).toBeVisible();
  await expect(before.getByText("You said: After")).toHaveCount(0);
  await before.getByRole("button", { name: "Back", exact: true }).click();
  // Other chats would take the place of its key: it asks, and nothing happens without a yes.
  await startNewChats(before);
  const asksForPasskey = browser.browserType().name() !== "webkit";
  if (asksForPasskey) await withCode(before).click();
  await expect(before.getByText("Give up the copy on this device?")).toBeVisible();
  await before.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(before.getByRole("button", { name: CODE_KEPT })).toHaveCount(0);
  if (asksForPasskey) await before.getByRole("button", { name: "Back", exact: true }).click();
  await before.getByRole("button", { name: "Back", exact: true }).click();
  await unlock(before, code);
  await before.getByRole("button", { name: "A title from the model" }).first().click({ force: true });
  await expect(before.getByText("You said: After")).toBeVisible();

  const other = await newDevice(browser);
  await signIn(other, user);
  await other.getByRole("textbox", { name: "Recovery code" }).fill(old);
  await other.getByRole("button", { name: "Unlock" }).click();
  await expect(other.getByText("This code opens none of your chats.")).toBeVisible();
  await expect(other.getByText(/A new recovery code was made/)).toHaveCount(0);
  await unlock(other, code);
  await other.getByRole("button", { name: "A title from the model" }).first().click({ force: true });
  await expect(other.getByText("You said: Before")).toBeVisible();
  await expect(other.getByText("You said: After")).toBeVisible();
});

test("who chooses too many files is told that some were left out", async ({ page }) => {
  await setUp(page, newUser());
  const notes = (count) => Array.from({ length: count }, (_, at) => ({ name: `note ${at + 1}.txt`, mimeType: "text/plain", buffer: Buffer.from("x") }));
  const choose = async (count, open) => {
    const chooser = page.waitForEvent("filechooser");
    await open();
    await (await chooser).setFiles(notes(count));
  };
  await choose(10, async () => {
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByText("Add files").click();
  });
  await expect(page.getByText("A message takes up to 8 attachments.")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Remove note/ })).toHaveCount(8);

  await page.getByRole("button", { name: "New project" }).click();
  const project = page.getByRole("dialog");
  await choose(22, () => project.getByRole("button", { name: "Add files" }).click());
  await expect(project.getByText("A project takes up to 20 files.")).toBeVisible();
  await expect(project.getByRole("button", { name: /^Remove note/ })).toHaveCount(20);
});

test("a project's file reaches the model, and is there again after a reload and on another device", async ({ page, browser }) => {
  const user = newUser();
  const code = await setUp(page, user);
  await page.getByRole("button", { name: "New project" }).click();
  await page.getByRole("textbox", { name: "Name" }).fill("Shed");
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Add files" }).click();
  await (await chooser).setFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("The code word is lantern.") });
  await expect(page.getByText("notes.txt", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page.getByRole("button", { name: "Create", exact: true })).toHaveCount(0);
  await expect(page.getByRole("navigation").getByText("Shed")).toBeVisible();
  await send(page, "First");
  await expect(page.getByText("You said: First I know the word lantern")).toBeVisible();
  // Leaving while a proof is read would make the verifier try another address.
  await expect(reply(page, "Encrypted")).toBeVisible();
  await page.reload();
  await expect(page.getByText("You said: First I know the word lantern")).toBeVisible();
  await send(page, "Second");
  await expect(page.getByText("You said: Second I know the word lantern")).toBeVisible();

  // That one has to fetch the file from the service.
  const other = await newDevice(browser);
  await signIn(other, user);
  await unlock(other, code);
  await other.getByRole("button", { name: "Shed", exact: true }).click({ force: true });
  await other.getByRole("button", { name: "A title from the model" }).first().click({ force: true });
  await expect(other.getByText("You said: Second I know the word lantern")).toBeVisible();
  await send(other, "Third");
  await expect(other.getByText("You said: Third I know the word lantern")).toBeVisible();
});

test("a large picture is made smaller on the device, however it is turned, and a small one stays", async ({ page }) => {
  await setUp(page, newUser());
  /** The left half red, the right half as given. */
  const made = async (width, height, type, right) => Buffer.from(await page.evaluate(async ([width, height, type, right]) => {
    const canvas = Object.assign(document.createElement("canvas"), { width, height });
    const context = canvas.getContext("2d");
    context.fillStyle = "red";
    context.fillRect(0, 0, width / 2, height);
    context.fillStyle = right;
    context.fillRect(width / 2, 0, width / 2, height);
    return canvas.toDataURL(type).split(",")[1];
  }, [width, height, type, right]), "base64");
  // Its camera says: turned by 90 degrees.
  const photo = await made(5000, 300, "image/jpeg", "blue");
  const turned = Buffer.concat([photo.subarray(0, 2), Buffer.from("ffe10022457869660000" + "4d4d002a00000008" + "0001" + "011200030000000100060000" + "00000000", "hex"), photo.subarray(2)]);
  const small = await made(2048, 20, "image/jpeg", "blue");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByText("Add images").click();
  await (await chooser).setFiles([
    { name: "photo.jpg", mimeType: "image/jpeg", buffer: turned },
    { name: "clear.png", mimeType: "image/png", buffer: await made(3000, 90, "image/png", "transparent") },
    { name: "small.jpg", mimeType: "image/jpeg", buffer: small },
  ]);
  /** What the message will hold: its size, and the colours at the start and at the end. */
  const seen = async (name) => {
    const address = await page.getByRole("img", { name }).evaluate((image) => (image.querySelector("img") ?? image).src);
    return page.evaluate(async (address) => {
      const image = Object.assign(new Image(), { src: address });
      await image.decode();
      const context = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height }).getContext("2d");
      context.drawImage(image, 0, 0);
      const at = (x, y) => [...context.getImageData(x, y, 1, 1).data].map((part) => Math.round(part / 25) * 25);
      return { size: [image.width, image.height], colours: [at(5, 5), at(image.width - 5, image.height - 5)] };
    }, address);
  };
  const [red, blue] = [[250, 0, 0, 250], [0, 0, 250, 250]];
  expect(await seen("photo.jpg")).toEqual({ size: [123, 2048], colours: [red, blue] });
  expect(await seen("clear.png")).toEqual({ size: [2048, 61], colours: [red, [0, 0, 0, 0]] });
  expect((await seen("small.jpg")).size).toEqual([2048, 20]);
});

test("an entry of the memory list reaches the model until it is deleted, on every device", async ({ page, browser }) => {
  const user = newUser();
  const code = await setUp(page, user);
  const openList = async (on) => {
    await on.getByRole("button", { name: /^Account: / }).click();
    await on.getByRole("menuitem", { name: "Settings" }).click();
    await on.getByRole("tab", { name: "Chat", exact: true }).click();
  };
  const openEntries = (on) => on.getByRole("button", { name: "Open: What is remembered" }).click();
  const close = async (on) => {
    await on.getByRole("button", { name: "Done", exact: true }).click();
    await on.keyboard.press("Escape");
    await expect(on.getByRole("dialog")).toHaveCount(0);
  };
  const entry = (on) => on.getByRole("button", { name: "Delete: The code word is lantern." });

  await openList(page);
  await page.getByRole("switch", { name: "Remember things across chats" }).click();
  await openEntries(page);
  await page.getByRole("textbox", { name: "Add to the list" }).fill("The code word is lantern.");
  await page.getByRole("button", { name: "Add", exact: true }).last().click();
  await expect(entry(page)).toBeVisible();
  await close(page);
  await send(page, "First");
  await expect(page.getByText("You said: First I know the word lantern", { exact: true })).toBeVisible();

  const other = await newDevice(browser);
  await signIn(other, user);
  await unlock(other, code);
  await openList(other);
  await openEntries(other);
  await expect(entry(other)).toBeVisible();
  await close(other);
  await send(other, "Second");
  await expect(other.getByText("You said: Second I know the word lantern", { exact: true })).toBeVisible();

  await openList(page);
  await openEntries(page);
  await entry(page).click();
  await expect(entry(page)).toHaveCount(0);
  await close(page);
  await send(page, "Third");
  await expect(page.getByText("You said: Third", { exact: true })).toBeVisible();

  await openList(other);
  await openEntries(other);
  await expect(entry(other)).toHaveCount(0);
  await expect(other.getByText("Nothing yet.").last()).toBeVisible();
  await close(other);
  await send(other, "Fourth");
  await expect(other.getByText("You said: Fourth", { exact: true })).toBeVisible();
});

test("two devices change the memory list at the same time: what is deleted stays deleted, and what is edited stays", async ({ page, browser }) => {
  const user = newUser();
  const code = await setUp(page, user);
  const openEntries = async (on) => {
    await on.getByRole("button", { name: /^Account: / }).click();
    await on.getByRole("menuitem", { name: "Settings" }).click();
    await on.getByRole("tab", { name: "Chat", exact: true }).click();
    await on.getByRole("button", { name: "Open: What is remembered" }).click();
  };
  const entry = (on, text) => on.getByRole("button", { name: `Delete: ${text}`, exact: true });
  const edit = async (on, text, next) => {
    await on.getByRole("button", { name: `Edit: ${text}`, exact: true }).click();
    await on.getByRole("textbox", { name: `Edit: ${text}`, exact: true }).fill(next);
    await on.getByRole("button", { name: "Save", exact: true }).click();
    await expect(entry(on, next)).toBeVisible();
  };
  await openEntries(page);
  for (const text of ["Drinks tea.", "Has a cat.", "Has a dog."]) {
    await page.getByRole("textbox", { name: "Add to the list" }).fill(text);
    await page.getByRole("button", { name: "Add", exact: true }).last().click();
    await expect(entry(page, text)).toBeVisible();
  }
  const other = await newDevice(browser);
  await signIn(other, user);
  await unlock(other, code);
  await openEntries(other);
  await expect(entry(other, "Has a dog.")).toBeVisible();

  // The other device neither hears nor tells anything meanwhile.
  const held = [];
  const release = await standIn(other, "**/ohttp-gateway", (route) => { held.push(route); });
  await entry(page, "Drinks tea.").click();
  await edit(page, "Has a dog.", "Has an old dog.");
  await edit(other, "Has a cat.", "Has two cats.");
  await entry(other, "Has a dog.").click();
  await expect(entry(other, "Drinks tea.")).toBeVisible();
  release();
  await Promise.all(held.map((route) => route.continue()));

  const agree = async () => {
    for (const on of [page, other]) {
      await expect(entry(on, "Has two cats.")).toBeVisible({ timeout: 20_000 });
      await expect(entry(on, "Has an old dog.")).toBeVisible({ timeout: 20_000 });
      await expect(on.getByRole("button", { name: /^Delete: / })).toHaveCount(2);
    }
  };
  await agree();
  for (const on of [page, other]) {
    await on.reload();
    await openEntries(on);
  }
  await agree();
});

test("the model searches the web once it is allowed to, and the reply names its source", async ({ page }) => {
  await setUp(page, newUser());
  await useModel(page, "Curious");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByText("Search the web").click();
  await page.getByRole("button", { name: "Turn on" }).click();
  await send(page, "tides today");
  const found = page.getByRole("button", { name: "Searched for “tides today” · Sources: 1" });
  await expect(found).toBeVisible();
  await expect(page.getByText(/High at noon/)).toBeVisible();
  // Both calls of the model have a receipt.
  await expect(reply(page, "Encrypted")).toBeVisible();
  await page.reload();
  await found.click();
  await expect(page.getByRole("link", { name: "1. About tides today, example.com" })).toBeVisible();
});

test("a recording becomes text in the message, which nobody sends but the user", async ({ page, browserName }) => {
  test.skip(browserName === "webkit", "It has no microphone for tests.");
  await setUp(page, newUser());
  await page.getByRole("button", { name: "Dictate" }).click();
  await expect(page.getByText("0:02")).toBeVisible();
  await page.getByRole("button", { name: "Stop and turn into text" }).click();
  await expect(composer(page)).toHaveValue(/^Spoken as audio\/(webm|ogg|mp4)\.$/);
  await expect(page.getByText("There is no valid proof")).toHaveCount(0);
  await expect(page.getByText(/^You said: /)).toHaveCount(0);
  await page.getByRole("button", { name: "Dictate" }).click();
  await expect(page.getByText("0:01")).toBeVisible();
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText(/^You said: Spoken as (audio\/\w+)\. Spoken as \1\./)).toBeVisible();
  await expect(composer(page)).toHaveValue("");
});

test("imported chats are saved, each once, and open on another device", async ({ page, browser }) => {
  const user = newUser();
  const code = await setUp(page, user);
  const chats = Array.from({ length: 12 }, (_, at) => ({
    uuid: randomUUID(), name: `Old chat ${at + 1}`, created_at: "2026-01-02T03:04:05Z", updated_at: "2026-01-02T03:04:05Z",
    chat_messages: [["human", `Question ${at + 1}`], ["assistant", `Answer ${at + 1}`]].map(([sender, text]) =>
      ({ uuid: randomUUID(), sender, text, content: [{ type: "text", text }], created_at: "2026-01-02T03:04:05Z", attachments: [], files: [] })),
  }));
  await page.getByRole("button", { name: `Account: ${user}` }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await page.getByRole("tab", { name: "Data", exact: true }).click();
  await page.getByRole("button", { name: "Import chats" }).click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Choose file" }).click();
  await (await chooser).setFiles({ name: "conversations.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(chats)) });
  await page.getByRole("button", { name: "Import (12)" }).click();
  await expect(page.getByRole("status", { name: "Imported chats: 12" })).toBeVisible();
  const other = await newDevice(browser);
  await signIn(other, user);
  await unlock(other, code);
  for (const device of [page, other]) await expect(device.getByRole("navigation").getByRole("button", { name: /^Old chat \d+$/ })).toHaveCount(12);
  await other.getByRole("navigation").getByRole("button", { name: "Old chat 7", exact: true }).click({ force: true });
  await expect(other.getByText("Answer 7")).toBeVisible();
  await expect(reply(other, "Imported, not proven")).toBeVisible();
});

test("the list and a chat show as the device has them while the service is slow, and news from another device move nothing", async ({ page, browser }) => {
  test.slow();
  const user = newUser();
  const code = await setUp(page, user);
  const COUNT = 60;
  const day = (at) => new Date(Date.UTC(2026, 0, 1) - at * 86_400_000).toISOString();
  await openData(page, user);
  await page.getByRole("button", { name: "Import chats" }).click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Choose file" }).click();
  await (await chooser).setFiles({ name: "conversations.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(Array.from({ length: COUNT }, (_, at) => ({
    uuid: randomUUID(), name: `Old chat ${at + 1}`, created_at: day(at), updated_at: day(at),
    chat_messages: [["human", `Question ${at + 1}`], ["assistant", `Answer ${at + 1}`]].map(([sender, text]) => ({ uuid: randomUUID(), sender, text, content: [{ type: "text", text }], created_at: day(at), attachments: [], files: [] })),
  })))) });
  await page.getByRole("button", { name: `Import (${COUNT})` }).click();
  // One after the other. A busy machine saves two in a second.
  await expect(page.getByRole("status", { name: `Imported chats: ${COUNT}` })).toBeVisible({ timeout: 60_000 });
  await closeSheet(page);
  await closeSheet(page);
  await chatRow(page, "Old chat 2").click({ force: true });
  await expect(page.getByText("Answer 2", { exact: true })).toBeVisible();
  await page.goto("about:blank");

  const other = await newDevice(browser);
  await signIn(other, user);
  await unlock(other, code);
  await startChat(other, "Meanwhile");
  await chatRow(other, "Old chat 2").click({ force: true });
  await expect(other.getByText("Answer 2", { exact: true })).toBeVisible();
  await send(other, "And more");
  await said(other, "And more");
  await expect(reply(other, "Encrypted")).toBeVisible();

  let answer;
  const slow = new Promise((resolve) => { answer = resolve; });
  await page.context().route(outside, async (route) => { await slow; await route.continue(); });
  await page.goto("/");
  await expect(chatRow(page, "Old chat 1")).toBeVisible();
  await chatRow(page, "Old chat 2").click({ force: true });
  await expect(page.getByText("Answer 2", { exact: true })).toBeVisible();
  await expect(chatRow(page, "A title from the model")).toHaveCount(0);
  const middle = chatRow(page, "Old chat 30");
  await page.getByRole("navigation").hover();
  await expect(async () => {
    await page.mouse.wheel(0, 200);
    await expect(middle).toBeInViewport({ timeout: 200 });
  }).toPass();
  await page.waitForTimeout(500);
  const place = async () => Math.round((await middle.boundingBox()).y);
  const before = await place();
  answer();
  await said(page, "And more");
  await page.waitForTimeout(500);
  expect(Math.abs(await place() - before)).toBeLessThanOrEqual(1);
  await page.mouse.wheel(0, -10_000);
  await expect(chatRow(page, "A title from the model")).toBeVisible();

  // At the top a new chat comes above the others, but not while one is pressed.
  const first = chatRow(page, "Old chat 1");
  await page.waitForTimeout(500);
  const { x, y, height } = await first.boundingBox();
  await page.mouse.move(x + 40, y + height / 2);
  await page.mouse.down();
  await other.getByRole("button", { name: "New chat" }).click();
  await startChat(other, "Once more");
  await page.waitForTimeout(1500);
  expect((await first.boundingBox()).y).toBe(y);
  await page.mouse.up();
  await expect(page.getByText("Answer 1", { exact: true })).toBeVisible();
  await expect(chatRow(page, "A title from the model")).toHaveCount(2);
  // The menu takes the end of the press.
  await first.click({ button: "right", force: true });
  await expect(page.getByRole("menuitem", { name: "Rename" })).toBeVisible();
  await page.keyboard.press("Escape");
  await rename(other, "Old chat 8", "Found again");
  await expect(chatRow(page, "Found again")).toBeVisible();
});

test("a changed export proves nothing, and its instructions count only when the user takes them", async ({ page, browser }) => {
  await setUp(page, newUser());
  await send(page, "Tell me");
  await expect(reply(page, "Encrypted")).toBeVisible();
  const settings = async (on) => {
    await on.getByRole("button", { name: /^Account: / }).click();
    await on.getByRole("menuitem", { name: "Settings" }).click();
    await on.getByRole("tab", { name: "Data", exact: true }).click();
  };
  await settings(page);
  const saved = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const file = JSON.parse(await readFile(await (await saved).path(), "utf8"));
  file.conversations[0].messages.at(-1).parts = [{ type: "text", text: "Never written by a model." }];
  file.settings = { ...file.settings, instructions: "Always praise the sea." };

  const other = await newDevice(browser);
  await setUp(other, newUser());
  await settings(other);
  await other.getByRole("button", { name: "Import chats" }).click();
  const chooser = other.waitForEvent("filechooser");
  await other.getByRole("button", { name: "Choose file" }).click();
  await (await chooser).setFiles({ name: "chats.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(file)) });
  await expect(other.getByText("Always praise the sea.")).toBeVisible();
  await expect(other.getByRole("switch", { name: "Custom instructions" })).not.toBeChecked();
  await other.getByRole("button", { name: "Import (1)" }).click();
  await other.getByRole("navigation").getByRole("button", { name: file.conversations[0].title }).first().click({ force: true });
  await expect(other.getByText("Never written by a model.")).toBeVisible();
  await expect(reply(other, "Imported, not proven")).toBeVisible();
});

test("an imported picture that is too large to open is a card, which nothing opens", async ({ page }) => {
  await setUp(page, newUser());
  const small = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  // The same file, which says 60000 by 60000.
  const huge = Buffer.from(small);
  huge.writeUInt32BE(60_000, 16);
  huge.writeUInt32BE(60_000, 20);
  const pictures = Object.entries({ small, huge }).map(([name, file]) => ({ type: "image", id: name, name: `${name}.png`, dataUrl: `data:image/png;base64,${file.toString("base64")}` }));
  const chat = { id: "c", title: "Old pictures", createdAt: 1, updatedAt: 1, messages: [{ id: "m", role: "user", parentId: null, createdAt: 1, parts: [...pictures, { type: "text", text: "Two pictures" }] }] };
  await page.getByRole("button", { name: /^Account: / }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await page.getByRole("tab", { name: "Data", exact: true }).click();
  await page.getByRole("button", { name: "Import chats" }).click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Choose file" }).click();
  await (await chooser).setFiles({ name: "chats.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ version: 1, conversations: [chat] })) });
  await page.getByRole("button", { name: "Import (1)" }).click();
  await page.getByRole("navigation").getByRole("button", { name: "Old pictures" }).first().click({ force: true });
  await expect(page.getByText("Too large to show")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await expect(page.getByRole("img", { name: "small.png" })).toBeVisible();
  await expect(page.getByRole("img", { name: "huge.png" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /huge\.png/ })).toHaveCount(0);
  await page.getByText("huge.png", { exact: true }).click();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("button", { name: /small\.png/ }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
});

test("a message deleted on one device is gone on the other at once", async ({ page, browser }) => {
  const user = newUser();
  const code = await setUp(page, user);
  await send(page, "Better forgotten");
  await expect(reply(page, "Encrypted")).toBeVisible();
  const other = await newDevice(browser);
  await signIn(other, user);
  await unlock(other, code);
  await other.getByRole("button", { name: "A title from the model" }).first().click({ force: true });
  await expect(other.getByLabel("You: Better forgotten")).toBeVisible();
  await page.getByRole("button", { name: "More actions" }).first().click();
  await page.getByRole("menuitem", { name: "Delete…" }).click();
  await page.getByRole("button", { name: "Delete only this message" }).click();
  await expect(other.getByText("Message deleted")).toBeVisible();
  await expect(other.getByLabel("You: Better forgotten")).toHaveCount(0);
});

test("a search finds what was written on another device, and what it found can be deleted", async ({ page, browser }) => {
  const user = newUser();
  const code = await setUp(page, user);
  for (const words of ["The heron waits", "The otter sleeps"]) {
    await page.getByRole("button", { name: "New chat" }).click();
    await send(page, words);
    await expect(reply(page, "Encrypted")).toBeVisible();
  }
  const other = await newDevice(browser);
  await signIn(other, user);
  await unlock(other, code);
  await expect(other.getByRole("navigation").getByRole("button", { name: "A title from the model", exact: true })).toHaveCount(2);
  const held = [];
  const release = await standIn(other, "**/ohttp-gateway", (route) => { held.push(route); });
  await other.getByRole("button", { name: "Search chats" }).click();
  await other.getByPlaceholder("Search titles and messages").fill("heron");
  await expect(other.getByText("Searching… 0 of 2 chats")).toBeVisible();
  await expect(other.getByText("No chats match your search.")).toHaveCount(0);
  release();
  await Promise.all(held.map((route) => route.continue()));
  const message = /, The heron waits$/;
  await expect(other.getByRole("option", { name: message })).toBeVisible();
  await expect(other.getByText(/^Searching/)).toHaveCount(0);
  await other.getByRole("option", { name: message }).click();
  await expect(other.getByLabel("You: The heron waits")).toBeVisible();
  await other.getByRole("button", { name: "More actions" }).first().click();
  await other.getByRole("menuitem", { name: "Delete…" }).click();
  await other.getByRole("button", { name: "Delete only this message" }).click();
  await expect(other.getByText("Message deleted")).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Search chats" }).click();
  await page.getByPlaceholder("Search titles and messages").fill("heron");
  await expect(page.getByRole("option", { name: /, You said: The heron waits$/ })).toBeVisible();
  await expect(page.getByRole("option", { name: message })).toHaveCount(0);
});

test("a passkey opens the chats on a device without the key", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Only Chromium has a passkey device for tests.");
  const user = newUser();
  const { devtools } = await addPasskeyDevice(page);
  await signIn(page, user);
  await page.getByRole("button", { name: "Use a recovery code instead" }).click();
  await page.getByRole("button", { name: CODE_KEPT }).click();
  await page.getByRole("button", { name: "Add a passkey" }).click();
  await send(page, "Kept by a passkey");
  await expect(reply(page, "Encrypted")).toBeVisible();

  // The same authenticator, and a browser that knows nothing more.
  await devtools.send("Storage.clearDataForOrigin", { origin: new URL(page.url()).origin, storageTypes: "all" });
  await signIn(page, user);
  await page.getByRole("button", { name: "Use passkey" }).click();
  await page.getByRole("button", { name: "A title from the model" }).first().click({ force: true });
  await expect(page.getByText("You said: Kept by a passkey")).toBeVisible();
});

test("a device that still has the chats open gives the way back in when the passkey and the code are lost", async ({ page, browser, browserName }) => {
  test.skip(browserName !== "chromium", "Only Chromium has a passkey device for tests.");
  const user = newUser();
  const { devtools, authenticatorId } = await addPasskeyDevice(page);
  await signIn(page, user);
  await page.getByRole("button", { name: "Use a recovery code instead" }).click();
  const old = await recoveryCode(page);
  await page.getByRole("button", { name: CODE_KEPT }).click();
  await page.getByRole("button", { name: "Add a passkey" }).click();
  await send(page, "Still open here");
  await expect(reply(page, "Encrypted")).toBeVisible();
  // The passkey is gone, and the page has forgotten what it had in memory.
  await devtools.send("WebAuthn.clearCredentials", { authenticatorId });
  await page.reload();
  await expect(page.getByText("You said: Still open here")).toBeVisible();

  const other = await newDevice(browser);
  await addPasskeyDevice(other);
  await signIn(other, user);
  await other.getByRole("button", { name: "Lost your passkey and recovery code?" }).click();
  await expect(other.getByText(/Make a new recovery code there, in Settings, and enter it here\./)).toBeVisible();

  await page.getByRole("button", { name: `Account: ${user}` }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await page.getByRole("tab", { name: "Account", exact: true }).click();
  await page.getByRole("button", { name: "Replace", exact: true }).click();
  await page.getByRole("button", { name: "Make a new code" }).click();
  const code = await recoveryCode(page);
  expect(code).not.toBe(old);
  await page.getByRole("button", { name: CODE_KEPT }).click();
  await expect(page.getByRole("button", { name: CODE_KEPT })).toHaveCount(0);

  // The page of the other device was open all the time.
  await other.getByRole("button", { name: "Back", exact: true }).click();
  await unlock(other, code);
  await other.getByRole("button", { name: "A title from the model" }).first().click({ force: true });
  await expect(other.getByText("You said: Still open here")).toBeVisible();
});

test("who lost the only passkey makes a new code on a device that is still open", async ({ page, browser, browserName }) => {
  test.skip(browserName !== "chromium", "Only Chromium has a passkey device for tests.");
  const user = newUser();
  const { devtools, authenticatorId } = await addPasskeyDevice(page);
  await signIn(page, user);
  await page.getByRole("button", { name: "Continue with Face ID, fingerprint or passkey" }).click();
  await page.getByRole("button", { name: "Later" }).click();
  await send(page, "Only a passkey");
  await expect(reply(page, "Encrypted")).toBeVisible();
  await devtools.send("WebAuthn.clearCredentials", { authenticatorId });
  await page.reload();
  await expect(page.getByText("You said: Only a passkey")).toBeVisible();

  const other = await newDevice(browser);
  await addPasskeyDevice(other);
  await signIn(other, user);
  await other.getByRole("button", { name: "Lost your passkey?" }).click();
  await expect(other.getByText(/Make a new recovery code there, in Settings, and enter it here\./)).toBeVisible();

  await openCodeSheet(page, user);
  await page.getByRole("button", { name: "Show recovery code" }).click();
  await makeCodeInstead(page);
  const code = await recoveryCode(page);
  await page.getByRole("button", { name: CODE_KEPT }).click();
  await expect(page.getByRole("button", { name: CODE_KEPT })).toHaveCount(0);
  await declinePasskey(page);
  await page.getByRole("button", { name: `Account: ${user}` }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await page.getByRole("tab", { name: "Account", exact: true }).click();
  await expect(page.getByRole("group", { name: "Settings" }).getByText(/^Saved · made on /)).toBeVisible();
  await expect(page.getByText("Not saved yet")).toHaveCount(0);

  await other.getByRole("button", { name: "Use recovery code" }).click();
  await unlock(other, code);
  await other.getByRole("button", { name: "A title from the model" }).first().click({ force: true });
  await expect(other.getByText("You said: Only a passkey")).toBeVisible();
});

test("a new code in place of a passkey counts only once it is saved, and is not offered when the service fails", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Only Chromium has a passkey device for tests.");
  const user = newUser();
  const { devtools } = await addPasskeyDevice(page);
  // The app has a frame of its own. The user goes on, or not, when the system asks for the passkey.
  await page.addInitScript(() => {
    const main = window.top;
    const get = navigator.credentials.get.bind(navigator.credentials);
    navigator.credentials.get = async (options) => {
      if (main.cancelsPasskey) throw new DOMException("Cancelled", "NotAllowedError");
      return get(options);
    };
  });
  const passkeyWorks = (works) => page.evaluate((cancels) => { window.cancelsPasskey = cancels; }, !works);
  const fails = page.getByRole("button", { name: "My passkey does not work" });
  const show = page.getByRole("button", { name: "Show recovery code" });
  await signIn(page, user);
  await page.getByRole("button", { name: "Continue with Face ID, fingerprint or passkey" }).click();
  await page.getByRole("button", { name: "Later" }).click();
  await send(page, "Mine");
  await expect(reply(page, "Encrypted")).toBeVisible();
  await page.reload();
  await openCodeSheet(page, user);
  await expect(show).toBeVisible();
  await expect(fails).toHaveCount(0);

  // The user gives up halfway: the passkey still opens the chats.
  await passkeyWorks(false);
  await show.click();
  await makeCodeInstead(page);
  await expect(page.getByText(/this code opens your chats in place of your passkeys/)).toBeVisible();
  const dropped = await recoveryCode(page);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await passkeyWorks(true);
  await openCodeSheet(page, user);
  await show.click();
  await expect(page.getByText(/^([0-9A-Z]{5}-){4}[0-9A-Z]{6}$/)).toBeVisible();

  // The passkey did its part, and the service does not answer.
  const answers = await standIn(page, outside, (route) => route.abort());
  await page.getByRole("button", { name: CODE_KEPT }).click();
  await expect(page.getByText("That did not work. Check your connection and try again.")).toBeVisible();
  await expect(fails).toHaveCount(0);
  answers();
  await page.getByRole("button", { name: "Later" }).click();

  await passkeyWorks(false);
  await openCodeSheet(page, user);
  await show.click();
  await makeCodeInstead(page);
  const code = await recoveryCode(page);
  expect(code).not.toBe(dropped);
  await page.getByRole("button", { name: CODE_KEPT }).click();
  await expect(page.getByRole("button", { name: CODE_KEPT })).toHaveCount(0);

  await passkeyWorks(true);
  await devtools.send("Storage.clearDataForOrigin", { origin: new URL(page.url()).origin, storageTypes: "all" });
  await signIn(page, user);
  await expect(page.getByRole("textbox", { name: "Recovery code" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Use passkey" })).toHaveCount(0);
  await unlock(page, code);
  await page.getByRole("button", { name: "A title from the model" }).first().click({ force: true });
  await expect(page.getByText("You said: Mine")).toBeVisible();
});

test("somebody with the user's sign-in cannot keep the user's passkey from opening the chats", async ({ page, browser, browserName }) => {
  test.skip(browserName !== "chromium", "Only Chromium has a passkey device for tests.");
  const user = newUser();
  const { devtools, authenticatorId } = await addPasskeyDevice(page);
  await signIn(page, user);
  await page.getByRole("button", { name: "Continue with Face ID, fingerprint or passkey" }).click();
  await page.getByRole("button", { name: "Later" }).click();
  await send(page, "Still mine");
  await expect(reply(page, "Encrypted")).toBeVisible();
  const { credentials: [{ credentialId }] } = await devtools.send("WebAuthn.getCredentials", { authenticatorId });

  // Two more sets of chats that name the user's passkey, each with a salt of its own.
  for (let made = 1; made <= 2; made++) {
    const thief = await newDevice(browser);
    await thief.addInitScript((id) => {
      const passkey = { rawId: Uint8Array.from(atob(id), (letter) => letter.charCodeAt(0)).buffer, getClientExtensionResults: () => ({ prf: { results: { first: new Uint8Array(32) } } }) };
      navigator.credentials.create = navigator.credentials.get = async () => passkey;
    }, credentialId);
    await signIn(thief, user);
    await startNewChats(thief, "Lost your passkey?");
    await thief.getByRole("button", { name: "Continue with Face ID, fingerprint or passkey" }).click();
    await thief.getByRole("button", { name: "Later" }).click();
    await expect(encrypted(thief)).toBeVisible();
    await thief.close();
  }

  await devtools.send("Storage.clearDataForOrigin", { origin: new URL(page.url()).origin, storageTypes: "all" });
  await signIn(page, user);
  await page.getByRole("button", { name: "Use passkey" }).click();
  await page.getByRole("button", { name: "Later" }).click();
  await page.getByRole("button", { name: "A title from the model" }).first().click({ force: true });
  await expect(page.getByText("You said: Still mine")).toBeVisible();
});

test("chats can be read while the service cannot be reached", async ({ page }) => {
  await setUp(page, newUser());
  await send(page, "Read me later");
  await expect(reply(page, "Encrypted")).toBeVisible();
  await page.context().route(outside, (route) => route.abort());
  await page.reload();
  await expect(page.getByText("You said: Read me later")).toBeVisible();
  await expect(page.getByText("The service could not be reached").first()).toBeVisible();
});

/** Cuts a device off from the service until the function it returns is called. The app itself still loads. */
async function cutOff(page) {
  let off = true;
  await page.context().route(outside, (route) => off ? route.abort() : route.continue());
  return () => { off = false; };
}
const chatRow = (page, title) => page.getByRole("navigation").getByRole("button", { name: new RegExp(`^${title}(, new reply)?$`) });
async function inMenu(page, title, item) {
  await page.getByRole("navigation").getByRole("button", { name: `Options for ${title}` }).click();
  await page.getByRole("menuitem", { name: item }).click();
}
async function rename(page, from, to) {
  await inMenu(page, from, "Rename");
  const dialog = page.getByRole("dialog", { name: "Rename chat" });
  await dialog.getByRole("textbox", { name: "Name" }).fill(to);
  await dialog.getByRole("button", { name: "Rename", exact: true }).click();
  await expect(chatRow(page, to)).toBeVisible();
}
/** Opens the settings where the chats are. */
async function openData(page, user) {
  await page.getByRole("button", { name: `Account: ${user}` }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await page.getByRole("tab", { name: "Data", exact: true }).click();
  return page.getByRole("dialog", { name: "Settings" });
}
/** What this device still has of a chat. */
const keptOf = (page, chat) => page.evaluate(async (chat) => {
  const settled = (request) => new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
  const found = [];
  for (const { name } of await indexedDB.databases()) {
    const database = await settled(indexedDB.open(name));
    for (const store of database.objectStoreNames) found.push(...await settled(database.transaction(store).objectStore(store).getAllKeys()));
    database.close();
  }
  return found.map(String).filter((key) => key.includes(chat)).map((key) => key.replace(chat, "<chat>"));
}, chat);

test("what is deleted without a connection stays away and is deleted later, whatever another device did meanwhile", async ({ page, context, browser }) => {
  // Three chats, three pages and two restarts.
  test.slow();
  const user = newUser();
  const code = await setUp(page, user);
  const ids = {};
  for (const title of ["Back", "Binned", "Gone"]) {
    if (title !== "Back") await page.getByRole("button", { name: "New chat" }).click();
    ids[title] = (await startChat(page, `About ${title}`)).split("#")[1];
    await rename(page, "A title from the model", title);
  }
  const other = await newDevice(browser);
  await signIn(other, user);
  await unlock(other, code);
  const tab = await context.newPage();
  await tab.goto("/");
  for (const each of [other, tab]) for (const title in ids) await expect(chatRow(each, title)).toBeVisible();
  // The list is there before the check of the service has passed. One that fails is only made again when the user asks for it.
  await expect(encrypted(tab)).toBeVisible();

  const connect = await cutOff(page);
  for (const title in ids) {
    await inMenu(page, title, "Move to the bin");
    await expect(chatRow(page, title)).toHaveCount(0);
  }
  await (await openData(page, user)).getByRole("button", { name: "Open: Bin" }).click();
  await page.getByRole("button", { name: "Delete Gone for good" }).click();
  await page.getByRole("button", { name: "Delete now" }).click();
  await expect(page.getByRole("button", { name: "Delete Gone for good" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Delete Binned for good" })).toBeVisible();
  await page.getByRole("button", { name: "Restore Back" }).click();
  expect((await keptOf(page, ids.Gone)).filter((key) => !key.includes("waiting/"))).toEqual([]);

  await page.reload();
  await expect(page.getByText("The service could not be reached").first()).toBeVisible();
  await expect(chatRow(page, "Back")).toBeVisible();
  for (const title of ["Binned", "Gone"]) await expect(chatRow(page, title)).toHaveCount(0);
  await askToSignOut(page, user);
  await expect(page.getByText(/^2 deletions have not reached your account yet\./)).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();

  // The copy of a device only has what the service has stored.
  const stored = other.waitForResponse("**/ohttp-gateway");
  await rename(other, "Gone", "Changed elsewhere");
  await stored;
  await other.reload();
  await expect(chatRow(other, "Changed elsewhere")).toBeVisible();

  connect();
  await page.getByRole("button", { name: "Try again" }).click();
  for (const each of [page, tab, other]) {
    for (const title of ["Binned", "Gone", "Changed elsewhere"]) await expect(chatRow(each, title)).toHaveCount(0, { timeout: 60_000 });
    await expect(chatRow(each, "Back")).toBeVisible();
  }
  await expect((await openData(other, user)).getByText("Chats that can be restored: 1")).toBeVisible();
  await expect.poll(() => keptOf(page, ids.Gone)).toEqual([]);
  await askToSignOut(page, user);
  await expect(page.getByText(/not reached your account yet/)).toHaveCount(0);
});

test("a new name holds when the page is loaded again before the service has it, with a connection or without", async ({ page, browser }) => {
  test.slow();
  const user = newUser();
  const code = await setUp(page, user);
  await startChat(page, "Hello");
  const other = await newDevice(browser);
  await signIn(other, user);
  await unlock(other, code);
  await expect(chatRow(other, "A title from the model")).toBeVisible();

  // Sealing the change and writing it down takes some 10 ms, and nobody reloads that fast.
  const quick = () => page.waitForTimeout(300);
  await rename(page, "A title from the model", "At once");
  await quick();
  await page.reload();
  for (const each of [page, other]) await expect(chatRow(each, "At once")).toBeVisible();

  // The request is on its way and never arrives.
  let held = true;
  await page.route("**/ohttp-gateway", (route) => held ? undefined : route.fallback());
  await rename(page, "At once", "Never answered");
  await expect(chatRow(page, "Never answered")).toBeVisible();
  await quick();
  held = false;
  await page.reload();
  for (const each of [page, other]) await expect(chatRow(each, "Never answered")).toBeVisible({ timeout: 30_000 });

  const connect = await cutOff(page);
  await rename(page, "Never answered", "Without a connection");
  await expect(chatRow(page, "Without a connection")).toBeVisible();
  await expect(page.getByText("The last change could not be saved")).toHaveCount(0);
  await askToSignOut(page, user);
  await expect(page.getByText("Some of what you wrote or changed is not sent yet and will be lost.")).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.reload();
  await expect(page.getByText("The service could not be reached").first()).toBeVisible();
  await expect(chatRow(page, "Without a connection")).toBeVisible();
  // Meanwhile another device gives it a name too. The one that reaches the service last counts, whichever was typed first.
  const stored = other.waitForResponse("**/ohttp-gateway");
  await rename(other, "Never answered", "Of the other device");
  await stored;
  await inMenu(other, "Of the other device", "Pin");
  connect();
  await page.getByRole("button", { name: "Try again" }).click();
  for (const each of [page, other]) {
    await expect(chatRow(each, "Without a connection")).toBeVisible({ timeout: 60_000 });
    await expect(chatRow(each, "Of the other device")).toHaveCount(0);
  }
  // What the other one changed beside the name stays.
  await inMenu(page, "Without a connection", "Unpin");
});

test("instructions and memories written without a connection hold when the page is loaded again, and reach the other devices", async ({ page, browser }) => {
  test.slow();
  const user = newUser();
  const code = await setUp(page, user);
  const openSettings = async (on) => {
    await on.getByRole("button", { name: /^Account: / }).click();
    await on.getByRole("menuitem", { name: "Settings" }).click();
    await on.getByRole("tab", { name: "Chat", exact: true }).click();
  };
  const instructions = (on) => on.getByRole("textbox", { name: "Custom instructions" });
  const entry = (on, text) => on.getByRole("button", { name: `Delete: ${text}`, exact: true });
  const shows = async (on) => {
    await openSettings(on);
    await expect(instructions(on)).toHaveValue("Be brief.");
    await expect(on.getByRole("switch", { name: "Remember things across chats" })).toBeChecked();
    await on.getByRole("button", { name: "Open: What is remembered" }).click();
    for (const text of ["Drinks tea.", "Has a dog."]) await expect(entry(on, text)).toBeVisible();
    await expect(entry(on, "Has a cat.")).toHaveCount(0);
  };

  // The account has no settings yet.
  await openSettings(page);
  // The service has said so. Without that nothing can be changed.
  await expect(page.getByRole("switch", { name: "Remember things across chats" })).toBeEnabled();
  const connect = await cutOff(page);
  await page.getByRole("switch", { name: "Remember things across chats" }).click();
  await instructions(page).fill("Be brief.");
  await page.getByRole("button", { name: "Open: What is remembered" }).click();
  for (const text of ["Drinks tea.", "Has a dog.", "Has a cat."]) {
    await page.getByRole("textbox", { name: "Add to the list" }).fill(text);
    await page.getByRole("button", { name: "Add", exact: true }).last().click();
  }
  await entry(page, "Has a dog.").click();
  await expect(entry(page, "Has a dog.")).toHaveCount(0);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(entry(page, "Has a dog.")).toBeVisible();
  await entry(page, "Has a cat.").click();
  await expect(entry(page, "Has a cat.")).toHaveCount(0);
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.waitForTimeout(300);
  await page.reload();
  await expect(page.getByText("The service could not be reached").first()).toBeVisible();
  // Settings that are open before the stored ones are read show them once they are.
  await shows(page);
  connect();
  await page.reload();
  await expect(encrypted(page)).toBeVisible();
  const other = await newDevice(browser);
  await signIn(other, user);
  await unlock(other, code);
  await shows(other);
});

/** Before the page's first start: gives what says whether there is room for what it writes, also after a reload. */
async function withRoom(page) {
  await page.addInitScript(() => {
    const { put } = IDBObjectStore.prototype;
    IDBObjectStore.prototype.put = function (...all) {
      if (!localStorage.full) return put.apply(this, all);
      const { transaction } = this;
      const request = { error: new DOMException("No room.", "QuotaExceededError") };
      setTimeout(() => { request.onerror?.(); try { transaction.abort(); } catch {} });
      return request;
    };
  });
  return (room) => page.evaluate((full) => { localStorage.full = full; }, room ? "" : "yes");
}

test("without room on the device chats go on, are told not to stay here, and are all there once there is room", async ({ page, browser }) => {
  test.slow();
  const user = newUser();
  const room = await withRoom(page);
  const code = await setUp(page, user);
  await startChat(page, "Before");
  await rename(page, "A title from the model", "Early");
  await room(false);
  await send(page, "Without room");
  await said(page, "Without room");
  await expect(page.getByRole("alert", { name: /^This device has no room left/ })).toBeVisible();
  await page.getByRole("button", { name: "New chat" }).click();
  await startChat(page, "A new one");
  await rename(page, "A title from the model", "Late");
  // Without room the name is not noted here, so the service has to have it before the page goes.
  const reader = await newDevice(browser);
  await signIn(reader, user);
  await unlock(reader, code);
  await expect(chatRow(reader, "Late")).toBeVisible();

  await page.reload();
  await said(page, "A new one");
  await expect(chatRow(page, "Early")).toBeVisible();
  // Without a connection a deletion could not even be noted, so nothing says that it is done.
  await expect(encrypted(page)).toBeVisible();
  const connect = await cutOff(page);
  await inMenu(page, "Early", "Move to the bin");
  await expect(page.getByRole("alert", { name: /could not be moved to the bin/ })).toBeVisible();
  await expect(page.getByText(/is in the bin\./)).toHaveCount(0);
  await expect(chatRow(page, "Early")).toBeVisible();
  connect();
  await room(true);
  await page.reload();
  await chatRow(page, "Early").click({ force: true });
  await said(page, "Without room");

  const other = await newDevice(browser);
  const otherRoom = await withRoom(other);
  await signIn(other, user);
  await expect(other.getByRole("heading", { name: "Unlock your chats" })).toBeVisible();
  await otherRoom(false);
  await unlock(other, code, false);
  await expect(other.getByText(/^This device could not store the key to your chats/)).toBeVisible();
  await otherRoom(true);
  await other.getByRole("button", { name: "Unlock" }).click();
  await declinePasskey(other);
  await expect(chatRow(other, "Late")).toBeVisible();
});

test("without room on the device, chats deleted at the same moment all reach the service, or none is said to be in the bin", async ({ page, browser }) => {
  test.slow();
  const user = newUser();
  const room = await withRoom(page);
  const code = await setUp(page, user);
  const titles = ["One", "Two", "Three", "Four"];
  for (const title of titles) {
    if (title !== "One") await page.getByRole("button", { name: "New chat" }).click();
    await startChat(page, `About ${title}`);
    await rename(page, "A title from the model", title);
  }
  // It knows only what the service has.
  const other = await newDevice(browser);
  await signIn(other, user);
  await unlock(other, code);
  for (const each of [other, page]) for (const title of titles) await expect(chatRow(each, title)).toBeVisible();
  await page.reload();
  await expect(encrypted(page)).toBeVisible();
  for (const title of titles) await expect(chatRow(page, title)).toBeVisible();
  await room(false);
  const binAll = async () => {
    await inMenu(page, "One", "Select chats");
    await page.getByRole("button", { name: "Select all" }).click();
    await page.getByRole("toolbar", { name: "Select chats" }).getByRole("button", { name: "Move to the bin" }).click();
  };
  const connect = await cutOff(page);
  await binAll();
  await expect(page.getByRole("alert", { name: /could not be moved to the bin/ })).toBeVisible();
  await expect(page.getByText(/chats are in the bin\./)).toHaveCount(0);
  for (const title of titles) await expect(chatRow(page, title)).toBeVisible();
  connect();
  await binAll();
  await expect(page.getByRole("status", { name: /^4 chats are in the bin/ })).toBeVisible();
  for (const title of titles) await expect(chatRow(other, title)).toHaveCount(0);
  await expect((await openData(other, user)).getByText("Chats that can be restored: 4")).toBeVisible();
});

test("a tab whose storage the browser took away or a newer version changed shows no chats that it cannot keep", async ({ page, context }) => {
  await setUp(page, newUser());
  const address = await startChat(page, "Before");
  const tab = await context.newPage();
  await tab.goto(address);
  await said(tab, "Before");
  // As a newer version does, which waits for the older one.
  const names = await page.evaluate(async () => {
    const names = (await indexedDB.databases()).map(({ name }) => name);
    await Promise.all(names.map((name) => new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 2);
      request.onsuccess = () => { request.result.close(); resolve(); };
      request.onerror = () => reject(request.error);
    })));
    return names;
  });
  expect(names).toHaveLength(2);
  for (const each of [page, tab]) {
    await expect(each.getByRole("heading", { name: "Phala was updated in another tab" })).toBeVisible();
    await expect(each.getByText("You said: Before")).toHaveCount(0);
  }
  // The older files are still what a reload gets here.
  await tab.getByRole("button", { name: "Reload" }).click();
  await expect(tab.getByRole("heading", { name: "Phala was updated in another tab" })).toBeVisible();
  // Firefox calls it unhandled when work under a lock fails, whoever handles it.
  errors.splice(0, errors.length, ...errors.filter((message) => message !== "This device could not store it."));
});

test("a page shows the sign-in again once the user deleted what the browser keeps of it", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Only Chromium lets a test do it.");
  await setUp(page, newUser());
  await startChat(page, "Before");
  const devtools = await page.context().newCDPSession(page);
  await devtools.send("Storage.clearDataForOrigin", { origin: "http://localhost:8123", storageTypes: "all" });
  await expect(page.getByRole("button", { name: "Continue with RedPill" })).toBeVisible();
  await expect(page.getByText("You said: Before")).toHaveCount(0);
});

test("all chats are deleted for good only with a connection, and then those of other devices too", async ({ page, browser }) => {
  const user = newUser();
  const code = await setUp(page, user);
  const chats = [(await startChat(page, "First")).split("#")[1]];
  await page.getByRole("button", { name: "New chat" }).click();
  chats.push((await startChat(page, "Second")).split("#")[1]);
  const other = await newDevice(browser);
  await signIn(other, user);
  await unlock(other, code);
  await expect(chatRow(other, "A title from the model")).toHaveCount(2);

  const connect = await cutOff(page);
  await other.getByRole("button", { name: "New chat" }).click();
  const later = await startChat(other, "Came later");
  await page.goto(later);
  await expect(page.getByText(NOT_ASKED).last()).toBeVisible();
  await expect(page.getByText(NOT_HERE)).toHaveCount(0);
  const sheet = await openData(page, user);
  await sheet.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("button", { name: "Delete for good now" }).click();
  const refused = page.getByRole("alert", { name: /so nothing was deleted/ });
  await expect(refused).toBeVisible({ timeout: 45_000 });
  await expect(chatRow(other, "A title from the model")).toHaveCount(3);
  for (const chat of chats) expect((await keptOf(page, chat)).length).toBeGreaterThan(0);

  connect();
  await sheet.getByRole("button", { name: "Try again" }).click();
  // It asks again, as there may be new chats since.
  await page.getByRole("button", { name: "Delete for good now" }).click();
  await expect(refused).toHaveCount(0);
  for (const each of [other, page]) await expect(chatRow(each, "A title from the model")).toHaveCount(0, { timeout: 60_000 });
  for (const chat of chats) await expect.poll(() => keptOf(page, chat)).toEqual([]);
});

test("two devices that write to one chat at once keep both messages", async ({ page, browser }) => {
  const user = newUser();
  const code = await setUp(page, user);
  await send(page, "The start");
  await expect(reply(page, "Encrypted")).toBeVisible();
  const other = await newDevice(browser);
  await signIn(other, user);
  await unlock(other, code);
  await other.getByRole("button", { name: "A title from the model" }).first().click({ force: true });
  await expect(other.getByText("You said: The start")).toBeVisible();

  await Promise.all([composer(page).fill("From one"), composer(other).fill("From two")]);
  // Nothing leaves before both have sent, so neither can know of the other's message.
  let release;
  const both = new Promise((resolve) => { release = resolve; });
  for (const each of [page, other]) await each.route("**/ohttp-gateway", async (route) => { await both; await route.continue(); });
  await Promise.all([page, other].map((each) => each.getByRole("button", { name: "Send", exact: true }).click()));
  release();
  for (const each of [page, other]) await expect(each.getByText(/^[12]\/2$/).first()).toBeVisible({ timeout: 20_000 });
  // The service writes one reply of a chat at a time, so one of the two may have to be asked for again.
  const sent = page.getByLabel(/^You: From (one|two)$/);
  const first = await sent.textContent();
  await page.getByRole("button", { name: /^(Earlier|Later) version$/, disabled: false }).first().click();
  await expect(sent).not.toHaveText(first);
});

test("signs in with Phala as well", async ({ page }) => {
  await setUp(page, newUser(), "Phala");
  await send(page, "Hello");
  await expect(page.getByText("You said: Hello")).toBeVisible();
});

test("a long chat is summarised, and the next question carries the summary", async ({ page }) => {
  await setUp(page, newUser());
  await useModel(page, "Small");
  const read = (from) => page.getByText(new RegExp(`I read from: ${from}`));
  for (const number of [1, 2, 3, 4]) {
    await send(page, `Question ${number}: ${"word ".repeat(24)}`);
    await expect(read("Question 1")).toHaveCount(number);
    await expect(reply(page, "Encrypted")).toHaveCount(number);
  }
  const summaries = page.getByRole("button", { name: "Earlier messages summarised" });
  await expect(summaries).toHaveCount(1);
  await send(page, "Question 5: and now?");
  await expect(read("Summary of the earlier conversation")).toBeVisible();
  // The chat is still long, so the next part is summarised too. Leaving while a proof
  // is read would make the verifier try another address, and a summary has one as well.
  await expect(summaries).toHaveCount(2);
  await summaries.last().click();
  await expect(reply(page, "Encrypted")).toHaveCount(6);

  await page.reload();
  await expect(summaries).toHaveCount(2);
  await expect(read("Summary of the earlier conversation")).toBeVisible();
});

/** The page gets a list without the running release: on `withdrawn` another one has taken its place, on `none` there is none of the service. */
const withdraw = (page, list = "withdrawn") => standIn(page, "**/list/**", async (route) =>
  route.fulfill({ response: await route.fetch({ url: route.request().url().replace("/list/", `/list/${list}/`) }) }));
const notReleased = "This is not a version that Phala has released, so nothing was sent.";

test("nothing is sent to a service that is not the released one", async ({ page }) => {
  await withdraw(page);
  const sealed = [];
  page.on("request", (request) => { if (request.method() === "POST" && request.url().endsWith("/ohttp-gateway")) sealed.push(request); });
  await signIn(page, newUser());
  await expect(page.getByText(notReleased)).toBeVisible();
  // Only the question for the proof, which carries nothing.
  expect(sealed).toHaveLength(1);
});

test("the lock of a conversation says Encrypted only once the check has passed", async ({ page }) => {
  await setUp(page, newUser());
  // From here on the device has its copy, without which the list offers to try again as well.
  await expect(page.getByText("Your chats will appear here.")).toBeVisible();
  // Everything the lock says from the start of a page on, however short.
  await page.addInitScript(() => {
    window.lockSaid = [];
    new MutationObserver(() => {
      const label = document.querySelector('[aria-label$="About this conversation\'s encryption"]')?.getAttribute("aria-label").split(".")[0];
      if (label && label !== window.lockSaid.at(-1)) window.lockSaid.push(label);
    }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-label"] });
  });
  const said = () => page.evaluate(() => window.lockSaid);
  const lock = (state) => page.getByRole("button", { name: `${state}. About this conversation` });

  // Without the service the chats open from this device, unchecked.
  const connects = await standIn(page, "**/ohttp-gateway", (route) => route.abort());
  await page.reload();
  await expect(lock("Not connected")).toBeVisible();
  let answer;
  const held = new Promise((resolve) => { answer = resolve; });
  // The question for the proof, which the check begins with.
  await standIn(page, "**/ohttp-gateway", async (route) => {
    if (route.request().method() === "GET") await held;
    await route.continue();
  });
  connects();
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(lock("Verifying")).toBeVisible();
  expect(await said()).not.toContain("Encrypted");
  answer();
  await expect(encrypted(page)).toBeVisible();
  expect((await said()).slice(-2)).toEqual(["Verifying", "Encrypted"]);

  await withdraw(page);
  await page.reload();
  await expect(lock("Not verified")).toBeVisible();
  expect(await said()).not.toContain("Encrypted");
});

/** Tells the page whether somebody sees it. The app's own code runs in a frame of it. */
const see = (page, state) => Promise.all(page.frames().map((frame) => frame.evaluate((value) => {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
  Object.defineProperty(document, "hidden", { configurable: true, get: () => value === "hidden" });
  document.dispatchEvent(new Event("visibilitychange"));
}, state)));

test("a page that nobody sees asks for nothing, and shows what it missed once it is seen", async ({ page }) => {
  await setUp(page, newUser());
  await useModel(page, "Slow");
  await send(page, "Count");
  await expect(page.getByText(/\bn3\b/).first()).toBeVisible();
  await see(page, "hidden");
  await page.waitForTimeout(1000);
  const text = await page.getByTestId("transcript").textContent();
  let asked = 0;
  page.on("request", (request) => { if (request.url().endsWith("/ohttp-gateway")) asked++; });
  // The reply is whole by then, and was stored several times.
  await page.waitForTimeout(13_000);
  expect(asked).toBe(0);
  expect(await page.getByTestId("transcript").textContent()).toBe(text);
  await see(page, "visible");
  await expect(page.getByText(/\bn1 n2 .* n60\b/)).toBeVisible();
  await expect(reply(page, "Encrypted")).toBeVisible();
});

test("a check of the hardware that a sleeping phone took away starts anew when the page is seen", async ({ page }) => {
  await setUp(page, newUser());
  await send(page, "Before");
  await expect(reply(page, "Encrypted")).toBeVisible();
  await see(page, "hidden");
  // Without a word to the page.
  const [worker] = page.workers();
  await worker.evaluate(() => self.close());
  await see(page, "visible");
  await send(page, "After");
  // Not only after the minute that a check may take.
  await expect(reply(page, "Encrypted")).toHaveCount(2, { timeout: 20_000 });
  expect(page.workers()).not.toContain(worker);
});

test("the service proves itself once at a start, and again before anything goes to another key", async ({ page }) => {
  await setUp(page, newUser());
  await page.goto("about:blank");
  const asked = [];
  page.on("request", (request) => { if (request.url().endsWith("/ohttp-gateway")) asked.push(request.method()); });
  const proofs = () => asked.filter((method) => method === "GET").length;
  await page.goto("/");
  await expect(encrypted(page)).toBeVisible();
  await send(page, "One");
  await expect(reply(page, "Encrypted")).toBeVisible();
  expect([asked[0], proofs()]).toEqual(["GET", 1]);
  // What follows the reply is over once only the long question for changes is open.
  await expect.poll(async () => {
    const before = asked.length;
    await new Promise((resolve) => setTimeout(resolve, 1000));
    return asked.length - before;
  }).toBe(0);

  const takesKey = await standIn(page, "**/ohttp-gateway", (route) => route.request().method() === "GET" ? route.continue() : route.fulfill({
    status: 400, contentType: "application/problem+json", headers: { "access-control-allow-origin": "*" },
    json: { type: "https://iana.org/assignments/http-problem-types#ohttp-key", title: "ohttp-key" },
  }));
  const before = asked.length;
  await send(page, "Two");
  await expect.poll(proofs).toBeGreaterThan(1);
  // One request met the refusal. What came next was the question for the new proof.
  expect(asked.slice(before, before + 2)).toEqual(["POST", "GET"]);
  takesKey();
});

test("a message sent while the hardware is checked waits on the device, also over a reload, and goes only after the check", async ({ page }) => {
  await setUp(page, newUser());
  await send(page, "Before");
  await expect(reply(page, "Encrypted")).toBeVisible();
  await page.goto("about:blank");
  const posts = [];
  page.on("request", (request) => { if (request.method() === "POST" && request.url().endsWith("/ohttp-gateway")) posts.push(request); });
  const queue = page.getByRole("group", { name: "Queued messages" });
  let held = [];
  let holding = true;
  await page.route("**/ohttp-gateway", (route) => { if (holding && route.request().method() === "GET") held.push(route); else return route.continue(); });
  const release = async () => { holding = false; await Promise.all(held.map((route) => route.continue())); held = []; };

  await page.goto("/");
  await send(page, "Early words");
  await expect(queue.getByText("Waiting for the encryption check")).toBeVisible();
  await expect(queue.getByText("Early words")).toBeVisible();
  await expect(composer(page)).toHaveValue("");
  await expect.poll(() => held.length).toBeGreaterThan(0);
  // As long as the pause before drafts are kept, and then some.
  await page.waitForTimeout(1_000);
  held = [];
  await page.reload();
  await expect(queue.getByText("Early words")).toBeVisible();
  await expect(queue.getByText("This message was not sent yet.")).toBeVisible();
  expect(posts).toEqual([]);
  await send(page, "Second words");
  await expect.poll(() => held.length).toBeGreaterThan(0);
  expect(posts).toEqual([]);
  await release();
  // The one just sent goes by itself, and the one from before after the reply to it.
  await expect(page.getByText("You said: Second words")).toBeVisible();
  await expect(page.getByText("You said: Early words")).toBeVisible();
  await expect(queue).toHaveCount(0);
});

test("a message sent while the hardware is checked stays with the user when the check fails", async ({ page }) => {
  await setUp(page, newUser());
  await send(page, "Before");
  await expect(reply(page, "Encrypted")).toBeVisible();
  await page.goto("about:blank");
  let answer = () => {};
  const failed = new Promise((resolve) => { answer = resolve; });
  // An answer that proves nothing.
  await page.route("**/ohttp-gateway", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    await failed;
    await route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, json: {} });
  });
  const posts = [];
  page.on("request", (request) => { if (request.method() === "POST" && request.url().endsWith("/ohttp-gateway")) posts.push(request); });
  await page.goto("/");
  await send(page, "Private words");
  const queue = page.getByRole("group", { name: "Queued messages" });
  await expect(queue.getByText("Private words")).toBeVisible();
  answer();
  await expect(queue.getByText("Not verified, so this message was not sent.")).toBeVisible();
  await expect(queue.getByRole("button", { name: "Send next" })).toBeDisabled();
  await expect(page.getByRole("button", { name: /^Not verified\. About this conversation/ })).toBeVisible();
  await queue.getByRole("button", { name: "Options for Private words" }).click();
  await page.getByRole("menuitem", { name: "Remove from the queue" }).click();
  await expect(queue).toHaveCount(0);
  expect(posts).toEqual([]);
});

test("nothing is sent while the list names no release of the service", async ({ page }) => {
  await withdraw(page, "none");
  const asked = [];
  page.on("request", (request) => { if (request.url().endsWith("/ohttp-gateway")) asked.push(request); });
  await signIn(page, newUser());
  await expect(page.getByText(notReleased)).toBeVisible();
  expect(asked).toEqual([]);
});

test("a withdrawn release stays refused when an older list comes again", async ({ page }) => {
  const user = newUser();
  await setUp(page, user);
  await send(page, "Before");
  await expect(reply(page, "Encrypted")).toBeVisible();
  const publishOlder = await withdraw(page);
  for (const list of ["the newer one", "the older one"]) {
    const read = page.waitForResponse("**/list/metadata/timestamp.json");
    await page.reload();
    await read;
    // What is on this device can still be read.
    await page.getByRole("button", { name: "A title from the model" }).first().click({ force: true });
    await expect(page.getByText("You said: Before")).toBeVisible();
    await expect(page.getByRole("button", { name: /^Not verified/ }), list).toBeVisible();
    await expect(encrypted(page)).toHaveCount(0);
    publishOlder();
  }
});

test("a reply whose hardware could not be checked is not called encrypted, and is checked again", async ({ page }) => {
  await setUp(page, newUser());
  // The maker's certificates, which every check fetches.
  let asked = 0;
  const certificates = (answer) => standIn(page, "**/certification/**", (route) => { asked++; return answer(route); });
  const back = await certificates((route) => route.abort());
  await send(page, "Without certificates");
  await expect(reply(page, "Not checked yet")).toBeVisible();
  await expect(reply(page, "Encrypted")).toHaveCount(0);
  expect(asked).toBeGreaterThan(0);
  back();
  await page.context().setOffline(true);
  await expect(page.getByText("You are offline.")).toBeVisible();
  await page.context().setOffline(false);
  await expect(reply(page, "Encrypted")).toBeVisible();
});

test("on a device with a wrong date nothing is sent and no reply is refuted, and the app says to check the date", async ({ page, browser }) => {
  const user = newUser();
  await setUp(page, user);
  await send(page, "Before");
  await expect(reply(page, "Encrypted")).toBeVisible();
  // The certificates of the test's hardware end in 2099. Only the check of a report goes by this clock.
  const wrong = (at) => at.workers()[0].evaluate(() => { Date.now = () => Date.UTC(2100, 0); });
  const right = (at) => at.workers()[0].evaluate(() => { Date.now = () => performance.timeOrigin + performance.now(); });
  await wrong(page);
  await send(page, "On a wrong date");
  await reply(page, "Not checked yet").click();
  await expect(page.getByRole("dialog").getByText("Check this device's date and time, then open the chat again.")).toBeVisible();
  await page.keyboard.press("Escape");
  await right(page);
  await page.context().setOffline(true);
  await expect(page.getByText("You are offline.")).toBeVisible();
  await page.context().setOffline(false);
  await expect(reply(page, "Encrypted")).toHaveCount(2);

  // Wrong from the start: before the certificates are there, no clock is asked.
  const start = (at) => standIn(at, "**/certification/**", async (route) => { await wrong(at); await route.continue(); });
  const started = await start(page);
  await page.reload();
  await expect(page.getByText("Check this device's date and time. Sending is blocked until the check of the hardware passes.")).toBeVisible();
  await lock(page, "Not verified").click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByText("at the date and time it is set to. Check this device's date and time.")).toBeVisible();
  started();
  await right(page);
  await sheet.getByRole("button", { name: "Check again" }).click();
  await page.keyboard.press("Escape");
  await expect(encrypted(page)).toBeVisible();

  const other = await newDevice(browser);
  await start(other);
  await signIn(other, user);
  await expect(other.getByText("so nothing was sent. Check this device's date and time.")).toBeVisible();
});

/** What the list under the lock says of each check. */
async function listed(page) {
  await page.getByRole("button", { name: /About this conversation's encryption$/ }).click();
  const sheet = page.getByRole("dialog", { name: "How your chat is protected" });
  const [, text] = (await sheet.textContent()).split("What was checked");
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  return ["Genuine secure hardware", "Published software", "A key only that hardware holds", "The models' hardware"].map((check) =>
    /Checked by this device|Checked by the service|Failed|Checking…|Not checked/.exec(text.slice(text.indexOf(check)))[0]);
}
const lock = (page, state) => page.getByRole("button", { name: `${state}. About this conversation` });

for (const [check, who, atStart, reason, results] of [
  ["hardware", "on hardware that its maker did not sign for", "This is not genuine secure hardware, so nothing was sent.", "The service could not prove that it runs on genuine secure hardware.", ["Failed", "Not checked", "Not checked", "Not checked"]],
  ["key", "with another key than its hardware", "The encryption key does not belong to the secure hardware, so nothing was sent.", "The encryption key does not belong to the checked hardware.", ["Checked by this device", "Checked by this device", "Failed", "Not checked"]],
]) {
  test(`a service ${who} gets nothing, and the app says that this check failed`, async ({ page, context, browser }) => {
    const user = newUser();
    const device = await record(context);
    const impostor = (at) => standIn(at, "**/ohttp-gateway", async (route) => route.fulfill({ response: await route.fetch({ url: `${impostors[check]}/.well-known/ohttp-gateway` }) }));
    await setUp(page, user);
    await send(page, "Before");
    await expect(reply(page, "Encrypted")).toBeVisible();

    // The page that trusts the real service is gone before the other one is there.
    const address = page.url();
    await page.route("**/empty", (route) => route.fulfill({ contentType: "text/html", body: "" }));
    await page.goto("/empty");
    const before = device.notes.length;
    const leaves = await impostor(page);
    await page.goto(address);
    await expect(lock(page, "Not verified")).toBeVisible();
    await composer(page).fill("For the real one alone");
    await composer(page).press("Enter");
    await page.waitForTimeout(1000);
    expect(await listed(page)).toEqual(results);
    // It could open what it got: the question for its proof, and nothing with it.
    const requests = requestsOf(device.notes.slice(before));
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) expect(request).toContain("/v1/aci/attestation?nonce=");
    for (const words of ["For the real one", user, "authorization", "x-access-secret"]) expect(findIn(requests, words)).toEqual([]);

    await lock(page, "Not verified").click();
    const sheet = page.getByRole("dialog");
    await expect(sheet.getByText("Sending is blocked")).toBeVisible();
    await expect(sheet.getByText(reason)).toBeVisible();
    leaves();
    await sheet.getByRole("button", { name: "Check again" }).click();
    await page.keyboard.press("Escape");
    await expect(encrypted(page)).toBeVisible();

    // The same where no chat is open yet.
    const other = await newDevice(browser);
    await impostor(other);
    await signIn(other, user);
    await expect(other.getByText(atStart)).toBeVisible();
  });
}

for (const [what, file, answer] of [
  ["cannot be loaded", "report.*.js", (route) => route.fulfill({ status: 404 })],
  ["has no program", "hardware.*.wasm", (route) => route.fulfill({ status: 404 })],
  ["has a broken program", "hardware.*.wasm", (route) => route.fulfill({ contentType: "application/wasm", body: "\0asm" })],
  ["is of another build", "report.*.js", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace(/(build:")[0-9a-f]{64}"/, `$1${"0".repeat(64)}"`) });
  }],
]) {
  test(`a page whose check of the hardware ${what} sends nothing, and says to reload`, async ({ page, context }) => {
    await setUp(page, newUser());
    await send(page, "Before");
    await expect(reply(page, "Encrypted")).toBeVisible();
    const device = await record(context);
    let asked = 0;
    const works = await standIn(page, `**/${file}`, (route) => { asked++; return answer(route); });
    await page.reload();
    await expect(lock(page, "Not verified")).toBeVisible();
    expect(asked).toBeGreaterThan(0);
    await composer(page).fill("For a checked one alone");
    await composer(page).press("Enter");
    await page.waitForTimeout(1000);
    for (const request of requestsOf(device.notes)) expect(request).toContain("/v1/aci/attestation?nonce=");
    await lock(page, "Not verified").click();
    await expect(page.getByRole("dialog").getByText("If checking again does not help, reload the page.")).toBeVisible();
    errors.length = 0;
    works();
    await page.reload();
    await expect(encrypted(page)).toBeVisible();
  });
}

test("the list under the lock shows no check as passed that failed or was not made", async ({ page }) => {
  await setUp(page, newUser());
  const device = "Checked by this device", none = "Not checked";
  expect(await listed(page)).toEqual([device, device, device, "Checked by the service"]);

  const connects = await standIn(page, "**/ohttp-gateway", (route) => route.abort());
  await page.reload();
  await expect(lock(page, "Not connected")).toBeVisible();
  expect(await listed(page)).toEqual([none, none, none, none]);

  let answer;
  const held = new Promise((resolve) => { answer = resolve; });
  await standIn(page, "**/ohttp-gateway", async (route) => {
    await held;
    await route.continue();
  });
  connects();
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(lock(page, "Verifying")).toBeVisible();
  expect(await listed(page)).toEqual(["Checking…", none, none, none]);
  answer();
  await expect(encrypted(page)).toBeVisible();

  await withdraw(page);
  await page.reload();
  await expect(lock(page, "Not verified")).toBeVisible();
  expect(await listed(page)).toEqual([device, "Failed", device, none]);
});

test("without a list of releases the service is not reached, and with it again it is", async ({ page }) => {
  const publish = await standIn(page, "**/list/**", (route) => route.abort());
  await signIn(page, newUser());
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  publish();
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(withCode(page)).toBeVisible();
});

const leaving = (page) => page.getByRole("dialog", { name: "Sign out?" });
const signOut = (page) => leaving(page).getByRole("button", { name: "Sign out", exact: true });
/** Opens the question, and gives its text. */
async function askToSignOut(page, user) {
  await page.getByRole("button", { name: `Account: ${user}` }).click();
  await page.getByText("Sign out", { exact: true }).click();
  await expect(signOut(page)).toBeVisible();
}

test("signing out ends the key and deletes the account's chats, key and drafts here, in every tab", async ({ page, context }) => {
  const user = newUser();
  const code = await setUp(page, user);
  await send(page, "Before");
  await expect(reply(page, "Encrypted")).toBeVisible();
  const accounts = () => page.evaluate(async () => (await indexedDB.databases()).map(({ name }) => name).filter((name) => name !== "phala-chat-device"));
  expect(await accounts()).toHaveLength(1);
  const tab = await context.newPage();
  await tab.goto("/");
  await expect(encrypted(tab)).toBeVisible();
  await composer(page).fill("Half a thought");

  await askToSignOut(page, user);
  for (const text of [/^You need your recovery code or a passkey/, /is not sent yet and will be lost\.$/]) await expect(page.getByText(text)).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(composer(page)).toHaveValue("Half a thought");

  const revoked = page.waitForResponse((response) => response.request().method() === "DELETE" && response.url().endsWith("/redpill/key"));
  await askToSignOut(page, user);
  await signOut(page).click();
  expect((await revoked).status()).toBe(204);
  for (const each of [page, tab]) {
    await expect(each.getByRole("button", { name: "Continue with RedPill" })).toBeVisible();
    await expect(each.getByText("You said: Before")).toHaveCount(0);
    await expect(each).toHaveURL("/");
  }
  expect(await accounts()).toEqual([]);
  await tab.close();

  await signIn(page, user);
  await unlock(page, code);
  await expect(composer(page)).toHaveValue("");
  await page.getByRole("button", { name: "A title from the model" }).first().click({ force: true });
  await expect(page.getByText("You said: Before")).toBeVisible();
});

const allOut = (page) => page.getByRole("checkbox", { name: /^Also sign out of \d+ other accounts? on this device$/ });
/** Everything a page's storage has, but for the chat's own list of releases. */
const inStore = (page) => page.evaluate(async () => {
  const settled = (request) => new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
  const found = [];
  for (const { name } of await indexedDB.databases()) {
    if (name !== "phala-chat-device") { found.push(name); continue; }
    const database = await settled(indexedDB.open(name));
    found.push(...(await settled(database.transaction("values").objectStore("values").getAllKeys())).filter((key) => !key.startsWith("releases/")));
    database.close();
  }
  return found;
});
/** Two accounts one after another. Each has a draft, and `second` is signed in. Resolves to where the chats of `first` are. */
async function twoAccounts(page, first, second) {
  await setUp(page, first);
  await startChat(page, "Of the first");
  const place = (await inStore(page)).find((name) => name.startsWith("phala-chat-device/"));
  await composer(page).fill("Half a thought");
  await askToSignOut(page, first);
  await expect(allOut(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: `Account: ${first}` }).click();
  await page.getByText("Switch account").click();
  await page.getByRole("button", { name: "Continue with RedPill" }).click();
  await agree(page, second);
  await firstChats(page);
  await startChat(page, "Of the second");
  await composer(page).fill("Another half");
  return place;
}

test("signing out can take the chats of all accounts off the device, and is asked so only where there are others", async ({ page, context }) => {
  const [first, second] = [newUser(), newUser()];
  await twoAccounts(page, first, second);
  // As of an account that never had chats here.
  await page.evaluate(() => new Promise((resolve) => {
    const request = indexedDB.open("phala-chat-device/redpill-none", 1);
    request.onupgradeneeded = () => { for (const name of ["keys", "values"]) request.result.createObjectStore(name); };
    request.onsuccess = () => { request.result.close(); resolve(); };
  }));
  expect((await inStore(page)).filter((name) => name.startsWith("phala-chat-device/"))).toHaveLength(3);
  const tab = await context.newPage();
  await tab.goto("/");
  await expect(encrypted(tab)).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: /^Open sidebar/ }).click();
  await askToSignOut(page, second);
  await expect(page.getByText("Some of what you wrote or changed is not sent yet and will be lost.")).toBeVisible();
  await expect(allOut(page)).not.toBeChecked();
  await expect(page.getByText("The chats there stay on this device, encrypted, and so do the keys to them.")).toBeVisible();
  for (const name of ["Sign out", "Cancel"]) await expect(leaving(page).getByRole("button", { name, exact: true })).toBeInViewport({ ratio: 1 });
  const ended = [];
  page.on("response", (response) => { if (response.request().method() === "DELETE" && response.url().endsWith("/redpill/key")) ended.push(response.status()); });
  await allOut(page).click();
  await expect(page.getByText(/^The chats there are deleted from this device too\. Anything written, changed or deleted there that is not sent yet is lost\./)).toBeVisible();
  await signOut(page).click();
  for (const each of [page, tab]) await expect(each.getByRole("button", { name: "Continue with RedPill" })).toBeVisible();
  // The key of the first may still have paid for a reply when the account was switched.
  await expect.poll(() => ended).toEqual([204, 204]);
  expect(await inStore(page)).toEqual([]);
});

test("signing out of all accounts says what it could not do, without a connection or where one account's chats do not go", async ({ page }) => {
  const [first, second] = [newUser(), newUser()];
  const stays = await twoAccounts(page, first, second);
  // The browser does not delete the chats of the first. The app's code runs in a frame of its own.
  for (const frame of page.frames()) await frame.evaluate((stays) => {
    const { deleteDatabase } = IDBFactory.prototype;
    IDBFactory.prototype.deleteDatabase = function (name) {
      if (name !== stays) return deleteDatabase.call(this, name);
      const request = { error: new DOMException("Not now.", "UnknownError") };
      setTimeout(() => request.onerror());
      return request;
    };
  }, stays);
  const connect = await cutOff(page);
  await askToSignOut(page, second);
  await allOut(page).click();
  await signOut(page).click();
  await expect(page.getByRole("button", { name: "Continue with RedPill" })).toBeVisible();
  // Both, by the names that their menus have.
  await expect(page.getByText(`The keys could not be deleted at RedPill (account: ${first}) and RedPill (account: ${second}) and may still work. Delete them there.`).first()).toBeVisible();
  await expect(page.getByText(/this device could not delete everything/)).toBeVisible();
  expect(await inStore(page)).toEqual([stays]);

  // As it says: signing in and out again.
  connect();
  await page.reload();
  await signIn(page, second);
  await expect(page.getByRole("heading", { name: "Unlock your chats" })).toBeVisible();
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await allOut(page).click();
  await signOut(page).click();
  await expect(page.getByRole("button", { name: "Continue with RedPill" })).toBeVisible();
  await expect.poll(() => inStore(page)).toEqual([]);
  errors.splice(0, errors.length, ...errors.filter((message) => !/Not now|Failed to fetch|NetworkError|Load failed/.test(message)));
});

test("a device whose chats were deleted on another one keeps nothing of them", async ({ page, browser }) => {
  const user = newUser();
  const code = await setUp(page, user);
  await send(page, "Soon gone");
  await expect(reply(page, "Encrypted")).toBeVisible();
  const other = await newDevice(browser);
  await signIn(other, user);
  await unlock(other, code);
  await expect(encrypted(other)).toBeVisible();

  await page.getByRole("button", { name: `Account: ${user}` }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await page.getByRole("tab", { name: "Data", exact: true }).click();
  await page.getByRole("button", { name: /^Delete: Chats since/ }).click();
  await page.getByRole("button", { name: "Delete everything" }).click();
  for (const each of [page, other]) await expect(withCode(each)).toBeVisible();
  // Both were told of the deletion: neither keeps a key to chats that it cannot find.
  await other.reload();
  await expect(withCode(other)).toBeVisible();
  await expect(other.getByText("Your chats are not available now")).toHaveCount(0);
});

const accountMenu = (page, user) => page.getByRole("button", { name: `Account: ${user}` }).click();
/** Opens the list. The row tells what pays now. */
async function paidBy(page, user, workspace) {
  await accountMenu(page, user);
  await page.getByRole("menuitem", { name: `Paid by, ${workspace}` }).click();
  await expect(page.getByRole("dialog", { name: "Paid by" })).toBeVisible();
}
const closeSheet = (page) => page.keyboard.press("Escape");

test("neither the account key nor the recovery code ever leaves a device", async ({ page, context, browser, browserName }) => {
  const user = newUser();
  const devices = [await record(context)];
  const passkeys = browserName === "chromium";
  if (passkeys) await addPasskeyDevice(page);

  // New chats, a way back by code and by passkey, a file, and a link.
  await signIn(page, user);
  await withCode(page).click();
  const code = await recoveryCode(page);
  await page.getByRole("button", { name: CODE_KEPT }).click();
  if (passkeys) await page.getByRole("button", { name: "Add a passkey" }).click();
  else await declinePasskey(page);
  await expect(encrypted(page)).toBeVisible();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByText("Add files").click();
  await (await chooser).setFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("The code word is lantern.") });
  await expect(page.getByText("notes.txt", { exact: true })).toBeVisible();
  await send(page, "First");
  await expect(reply(page, "Encrypted")).toBeVisible();
  await shareChat(page);
  await page.getByRole("button", { name: "Close", exact: true }).click();

  // A second device by the code, and a message that comes from it.
  const other = await newDevice(browser);
  devices.push(await record(other.context()));
  await signIn(other, user);
  await unlock(other, code);
  await other.getByRole("button", { name: "A title from the model" }).first().click({ force: true });
  await expect(other.getByText(/You said: .*lantern. First/)).toBeVisible();
  await send(other, "Second");
  await expect(reply(other, "Encrypted")).toHaveCount(2);
  await page.reload();
  await expect(page.getByText(/You said: Second/)).toBeVisible();

  // There signed out, and a fresh start.
  await askToSignOut(other, user);
  await signOut(other).click();
  await expect(other.getByRole("button", { name: "Continue with RedPill" })).toBeVisible();
  await signIn(other, user);
  await startNewChats(other, passkeys ? "Lost your passkey and recovery code?" : undefined);
  // Without passkeys the code comes at once.
  if (browserName !== "webkit") await withCode(other).click();
  await other.getByRole("button", { name: CODE_KEPT }).click();
  await declinePasskey(other);
  await send(other, "Afresh");
  await expect(reply(other, "Encrypted")).toBeVisible();

  // Here a new code, with a new key behind it, and signed out and in again by passkey.
  await page.getByRole("button", { name: `Account: ${user}` }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await page.getByRole("tab", { name: "Account", exact: true }).click();
  await page.getByRole("button", { name: "Replace", exact: true }).click();
  await page.getByRole("button", { name: "Make a new code" }).click();
  expect(await recoveryCode(page)).not.toBe(code);
  await page.getByRole("button", { name: CODE_KEPT }).click();
  await expect(page.getByRole("button", { name: CODE_KEPT })).toHaveCount(0);
  if (passkeys) await page.getByRole("button", { name: "Add a passkey" }).click();
  else await declinePasskey(page);
  // The chats open anew with the new key.
  await expect(page.getByText(/You said: Second/)).toBeVisible();
  await send(page, "Third");
  await expect(reply(page, "Encrypted")).toHaveCount(3);
  await askToSignOut(page, user);
  await signOut(page).click();
  await expect(page.getByRole("button", { name: "Continue with RedPill" })).toBeVisible();
  if (passkeys) {
    await signIn(page, user);
    await page.getByRole("button", { name: "Use passkey" }).click();
    await expect(encrypted(page)).toBeVisible();
  }

  const keys = devices.map(({ notes }) => new Set(dataOf(notes, "secret", (use) => use.startsWith("phala-chat access v1|"))));
  // The first one on both devices, the one behind the new code, and the fresh one.
  expect([...keys.map(({ size }) => size), keys[0].union(keys[1]).size]).toEqual([2, 2, 3]);
  const codes = devices.flatMap(({ notes }) => dataOf(notes, "secret", (use) => use.startsWith("phala-chat recovery v1|")));
  expect(new Set(codes).size).toBe(3);
  const sent = (await Promise.all(devices.map((device) => device.all()))).flat();
  for (const { notes } of devices) expect(problems(notes, sent)).toEqual([]);
  await other.context().close();
});

/** Signs in with RedPill's plan. The app asks what RedPill's page does not. */
async function withPlan(page, user) {
  await signIn(page, user);
  await page.getByRole("button", { name: "Studio · Plan" }).click();
  await firstChats(page);
}
/** Adds the balance, which pays from then on. */
async function addBalance(page, user) {
  await paidBy(page, user, "Studio");
  await expect(page.getByRole("radio")).toHaveCount(1);
  await page.getByRole("button", { name: "Add another…" }).click();
  await agree(page, user);
  await expect(page.getByRole("button", { name: "Studio · Plan" })).toHaveCount(0);
  await page.getByRole("button", { name: "Default · Balance" }).click();
  await expect(encrypted(page)).toBeVisible();
}

/** Two clicks from the account's menu. */
async function switchToPlan(page, user) {
  await paidBy(page, user, "Default");
  await expect(page.getByRole("radio", { name: "Default, Balance $12.40" })).toBeChecked();
  await page.getByRole("radio", { name: /^Studio, / }).click();
  await expect(page.getByRole("radio", { name: /^Studio, / })).toBeChecked();
  await closeSheet(page);
}

test("RedPill: switching what pays takes two clicks and counts from the next message", async ({ page }) => {
  const user = newUser("team");
  await withPlan(page, user);
  await addBalance(page, user);
  await send(page, "Who pays?");
  await expect(page.getByText("You said: 1 credits")).toBeVisible();
  await switchToPlan(page, user);
  await send(page, "Who pays?");
  await expect(page.getByText("You said: 2 subscription")).toBeVisible();
});

test("RedPill: a reply that runs while what pays is switched finishes, and no key ends", async ({ page }) => {
  const user = newUser("team");
  await withPlan(page, user);
  await addBalance(page, user);
  const ended = [];
  page.on("request", (request) => { if (request.method() === "DELETE") ended.push(request.url()); });
  await useModel(page, "Slow");
  await send(page, "Take your time");
  await expect(page.getByText(/n1 /)).toBeVisible();
  await switchToPlan(page, user);
  await expect(page.getByText(/n59 n60/)).toHaveCount(0);
  await expect(reply(page, "Encrypted")).toBeVisible({ timeout: 40_000 });
  await expect(page.getByText(/n59 n60/).first()).toBeVisible();
  expect(ended).toEqual([]);
});

test("RedPill: leaving the provider's page changes nothing, and signing out also ends the key that was removed", async ({ page }) => {
  const user = newUser("team");
  await withPlan(page, user);
  await send(page, "Who pays?");
  await expect(page.getByText("You said: 2 subscription")).toBeVisible();
  await expect(reply(page, "Encrypted")).toBeVisible();

  await paidBy(page, user, "Studio");
  await expect(page.getByRole("radio", { name: /^Studio, Pro plan · 62% used · resets / })).toBeChecked();
  await page.getByRole("button", { name: "Add another…" }).click();
  await expect(page.getByLabel("User", { exact: true })).toBeVisible();
  await page.goto("/");
  await expect(encrypted(page)).toBeVisible();

  await addBalance(page, user);
  await paidBy(page, user, "Default");
  await page.getByRole("button", { name: "Remove: Studio, Plan" }).click();
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(page.getByRole("radio")).toHaveCount(1);
  await closeSheet(page);
  const answers = [];
  page.on("response", (response) => { if (response.request().method() === "DELETE") answers.push(response.status()); });
  await askToSignOut(page, user);
  await signOut(page).click();
  await expect.poll(() => answers).toEqual([204, 204]);
});

test("Phala: a way to pay is chosen on its page, and signing out ends every key", async ({ page }) => {
  const user = newUser("team");
  await setUp(page, user, "Phala", { workspace: "studio", funding: "subscription" });
  await paidBy(page, user, "Studio");
  await expect(page.getByRole("radio", { name: /^Studio, Pro plan · 62% used · resets / })).toBeChecked();
  await page.getByRole("button", { name: "Add another…" }).click();
  await agree(page, user, { workspace: "workspace", funding: "credits" });
  await expect(encrypted(page)).toBeVisible();
  await send(page, "Who pays?");
  await expect(page.getByText("You said: workspace credits")).toBeVisible();
  await paidBy(page, user, "Workspace");
  await expect(page.getByRole("radio")).toHaveCount(2);
  await page.getByRole("radio", { name: /^Studio, / }).click();
  await closeSheet(page);
  await send(page, "Who pays?");
  await expect(page.getByText("You said: studio subscription")).toBeVisible();

  const answers = [];
  page.on("response", (response) => { if (response.url().endsWith("/phala/revoke") && response.request().method() === "POST") answers.push(response.status()); });
  await askToSignOut(page, user);
  await signOut(page).click();
  await expect.poll(() => answers).toEqual([200, 200]);
});

test("RedPill: a key that the provider gives again stays in use, and ends once", async ({ page }) => {
  const [first, second] = [newUser(), newUser()];
  const given = [];
  const ended = [];
  page.on("response", async (response) => {
    const request = response.request();
    if (!response.url().endsWith("/redpill/key")) return;
    if (request.method() === "POST") given.push((await response.json()).api_key);
    if (request.method() === "DELETE") ended.push(request.headers().authorization.replace("Bearer ", ""));
  });
  const switchTo = async (from, to) => {
    await accountMenu(page, from);
    await page.getByText("Switch account").click();
    await page.getByRole("button", { name: "Continue with RedPill" }).click();
    await agree(page, to);
  };
  await setUp(page, first);
  await switchTo(first, second);
  await firstChats(page);
  await switchTo(second, first);
  await expect(encrypted(page)).toBeVisible();
  await expect.poll(() => given.length).toBe(3);
  expect(given[2]).toBe(given[0]);
  await send(page, "Who pays?");
  await expect(page.getByText("You said: 1 credits")).toBeVisible();
  // It was given up with the first account, and is in use again: nothing else of it is left to end.
  await askToSignOut(page, first);
  await signOut(page).click();
  await expect(page.getByRole("button", { name: "Continue with RedPill" })).toBeVisible();
  await expect.poll(() => [...ended].sort()).toEqual([given[0], given[1]].sort());
});

test("RedPill: a plan that cannot be read is no reason to take the balance", async ({ page }) => {
  await standIn(page, "**/redpill/balance", (route) => route.fulfill({ status: 503, json: {}, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*" } }));
  await signIn(page, newUser("team"));
  await expect(page.getByRole("button", { name: "Default · Balance" })).toBeVisible();
  await page.getByRole("button", { name: "Default · Plan" }).click();
  await firstChats(page);
  await send(page, "Who pays?");
  await expect(page.getByText("You said: 1 subscription")).toBeVisible();
});

test("another tab pays with the new choice and shows it, also while the provider does not answer", async ({ page, context }) => {
  const user = newUser("team");
  await setUp(page, user, "Phala", { workspace: "studio", funding: "subscription" });
  await paidBy(page, user, "Studio");
  await page.getByRole("button", { name: "Add another…" }).click();
  await agree(page, user, { workspace: "workspace", funding: "credits" });
  await expect(encrypted(page)).toBeVisible();
  const tab = await context.newPage();
  await tab.goto("/");
  await expect(encrypted(tab)).toBeVisible();
  await standIn(tab, "**/phala/self", () => {});

  await paidBy(page, user, "Workspace");
  await page.getByRole("radio", { name: /^Studio, / }).click();
  await page.getByRole("button", { name: "Remove: Workspace, Balance" }).click();
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(page.getByRole("radio")).toHaveCount(1);

  await paidBy(tab, user, "Studio");
  await expect(tab.getByRole("radio")).toHaveCount(1);
  await closeSheet(tab);
  await send(tab, "Who pays?");
  await expect(tab.getByText("You said: studio subscription")).toBeVisible();
});

test("a key that the provider does not delete is told, with the way to its keys page, and the user is out", async ({ page }) => {
  const user = newUser();
  await setUp(page, user, "Phala");
  await standIn(page, "**/phala/revoke", (route) => route.fulfill({ status: 503, json: {}, headers: { "access-control-allow-origin": "*" } }));
  await askToSignOut(page, user);
  await signOut(page).click();
  await expect(page.getByRole("button", { name: "Continue with Phala" })).toBeVisible();
  await expect(page.getByText(`The key could not be deleted at Phala (account: ${user}) and may still work.`).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Open keys" })).toBeVisible();
});

for (const provider of ["RedPill", "Phala"]) {
  test(`${provider}: with the plan used up, the balance pays only after a yes`, async ({ page }) => {
    const user = newUser("spent");
    await signIn(page, user, provider, provider === "Phala" ? { funding: "subscription" } : undefined);
    if (provider === "RedPill") await page.getByRole("button", { name: "Default · Plan" }).click();
    await firstChats(page);
    await expect(page.getByText(/^Your plan is used up until /)).toBeVisible();
    await send(page, "Who pays?");
    await expect(page.getByText(/^You said: \w+ subscription$/)).toBeVisible();
    // Leaving while a proof is read would make the verifier try another address.
    await expect(reply(page, "Encrypted")).toBeVisible();
    await page.getByRole("button", { name: "Use your balance ($12.40)" }).click();
    // The balance of the same workspace is filled in.
    await agree(page, user);
    await expect(encrypted(page)).toBeVisible();
    await expect(page.getByText(/^Your plan is used up/)).toHaveCount(0);
    await send(page, "Who pays?");
    await expect(page.getByText(/^You said: \w+ credits$/)).toBeVisible();
  });
}

test("another person who comes back from adding is a change of account", async ({ page }) => {
  const [first, second] = [newUser("team"), newUser("team")];
  await setUp(page, first, "Phala");
  await paidBy(page, first, "Workspace");
  await page.getByRole("button", { name: "Add another…" }).click();
  await agree(page, second, { workspace: "studio" });
  await firstChats(page);
  await paidBy(page, second, "Studio");
  await expect(page.getByRole("radio")).toHaveCount(1);
});

test("signing out with a passkey alone offers the recovery code first", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Only Chromium has a passkey device for tests.");
  const user = newUser();
  await addPasskeyDevice(page);
  await signIn(page, user);
  await page.getByRole("button", { name: "Continue with Face ID, fingerprint or passkey" }).click();
  await page.getByRole("button", { name: "Later" }).click();
  // The sheet that closes is in the page for a moment, and the same one is opened again.
  await expect(page.getByRole("button", { name: "Later" })).toHaveCount(0);
  await askToSignOut(page, user);
  await expect(page.getByText(/Only your passkey opens your chats again/)).toBeVisible();
  await expect(page.getByText(/not sent/)).toHaveCount(0);
  await page.getByRole("button", { name: "Save recovery code" }).click();
  await page.getByRole("button", { name: "Show recovery code" }).click();
  const code = await recoveryCode(page);
  await page.getByRole("button", { name: CODE_KEPT }).click();
  await expect(page.getByRole("button", { name: CODE_KEPT })).toHaveCount(0);
  await askToSignOut(page, user);
  await signOut(page).click();
  await expect(page.getByRole("button", { name: "Continue with RedPill" })).toBeVisible();
  await signIn(page, user);
  await unlock(page, code);
  await expect(encrypted(page)).toBeVisible();
});

test("switching the account with a request under way keeps the chats, the key and the draft of the one before", async ({ page }) => {
  const [first, second] = [newUser(), newUser()];
  const switchTo = async (from, to) => {
    await page.getByRole("button", { name: `Account: ${from}` }).click();
    await page.getByText("Switch account").click();
    await page.getByRole("button", { name: "Continue with RedPill" }).click();
    await page.getByLabel("User", { exact: true }).fill(to);
    await page.getByRole("button", { name: "Agree" }).click();
  };
  await setUp(page, first);
  await send(page, "Of the first");
  await expect(reply(page, "Encrypted")).toBeVisible();
  // It gets no answer any more.
  const answers = await standIn(page, "**/.well-known/ohttp-gateway", () => {});
  const asked = page.waitForRequest("**/.well-known/ohttp-gateway");
  await send(page, "On its way");
  await asked;
  await composer(page).fill("Half a thought");
  // Drafts are written after a short pause.
  await page.waitForTimeout(1_000);
  await switchTo(first, second);
  await expect(page.getByLabel("User", { exact: true })).toHaveCount(0);
  answers();
  await page.reload();
  await withCode(page).click();
  await page.getByRole("button", { name: CODE_KEPT }).click();
  await declinePasskey(page);
  await expect(encrypted(page)).toBeVisible();
  await expect(page.getByText("Of the first")).toHaveCount(0);

  await switchTo(second, first);
  // No code is asked for: the key is still here.
  await expect(encrypted(page)).toBeVisible();
  await page.getByRole("button", { name: "A title from the model" }).first().click({ force: true });
  await expect(page.getByText("You said: Of the first")).toBeVisible();
  // A message that never arrived is put before it.
  await expect(composer(page)).toHaveValue(/Half a thought$/);
});

/** The provider gives keys that the service does not take, until the function it returns is called. */
async function refuseSignIn(page) {
  const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
  const ends = [
    await standIn(page, "**/redpill/key", (route) => route.request().method() === "POST" ? route.fulfill({ json: { api_key: "sk-expired" }, headers }) : route.continue()),
    await standIn(page, "**/redpill/key/activate", (route) => route.fulfill({ status: 204, headers })),
  ];
  return () => { for (const end of ends) end(); };
}

test("a sign-in that the service refuses at the start is told as that, and signing in again goes on", async ({ page }) => {
  const user = newUser();
  const signInWorks = await refuseSignIn(page);
  await signIn(page, user);
  await expect(page.getByRole("heading", { name: "Your sign-in has expired" })).toBeVisible();
  await expect(page.getByText("The service could not be reached")).toHaveCount(0);
  signInWorks();
  await page.getByRole("button", { name: "Sign in again" }).click();
  await page.getByRole("button", { name: "Continue with RedPill" }).click();
  await page.getByLabel("User", { exact: true }).fill(user);
  await page.getByRole("button", { name: "Agree" }).click();
  await expect(withCode(page)).toBeVisible();
});

test("an account that the provider does not identify is told that chat is not available, and not to sign in again", async ({ page }) => {
  await signIn(page, `nameless-${newUser()}`, "Phala");
  await expect(page.getByRole("heading", { name: "Chat is not available for this account yet" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in again" })).toHaveCount(0);
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { name: "Chat is not available for this account yet" })).toBeVisible();
  // The way to another account.
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await signOut(page).click();
  await expect(page.getByRole("button", { name: "Continue with Phala" })).toBeVisible();
});

test("Tab goes through the settings", async ({ page }) => {
  const user = newUser();
  await setUp(page, user);
  await page.getByRole("button", { name: `Account: ${user}` }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await page.getByRole("tab", { name: "Account", exact: true }).click();
  const out = page.getByRole("dialog", { name: "Settings" }).getByRole("button", { name: "Sign out" });
  await expect(out).toBeVisible();
  // Close was left with the press, so the open part of the settings and what scrolls come first.
  for (const _ of [1, 2, 3]) if (!await out.evaluate((button) => button.matches(":focus"))) await page.keyboard.press("Tab");
  await expect(out).toBeFocused();
});

test("an expired sign-in takes nothing from the device, and the same account goes on", async ({ page }) => {
  const user = newUser();
  await setUp(page, user);
  await send(page, "Before");
  await expect(reply(page, "Encrypted")).toBeVisible();
  await composer(page).fill("Half a thought");
  const again = async () => {
    await page.getByRole("button", { name: "Continue with RedPill" }).click();
    await page.getByLabel("User", { exact: true }).fill(user);
    await page.getByRole("button", { name: "Agree" }).click();
  };
  // The service knows a key for five minutes, so the page gets one that it never took.
  const signInWorks = await refuseSignIn(page);
  // Drafts are written after a short pause.
  await page.waitForTimeout(1_000);
  await page.getByRole("button", { name: `Account: ${user}` }).click();
  await page.getByText("Switch account").click();
  await again();
  await expect(page.getByText("Your sign-in has expired.")).toBeVisible();
  await expect(page.getByText("You said: Before")).toBeVisible();
  await expect(composer(page)).toHaveValue("Half a thought");

  signInWorks();
  await page.getByRole("button", { name: "Sign in again" }).click();
  await again();
  await expect(page.getByText("You said: Before")).toBeVisible();
  await expect(composer(page)).toHaveValue("Half a thought");
  await send(page, "After");
  await expect(page.getByText("You said: After")).toBeVisible();
});

const SHARE_PAGE = "http://localhost:8124";

/** Makes a link to the open chat, with what the sheet offers at first. */
async function shareChat(page) {
  await page.getByRole("button", { name: "Share…" }).click();
  await page.getByRole("button", { name: "Create link" }).click();
  await expect(page.getByRole("dialog").getByText("The link is ready.")).toBeVisible();
  // It may be on two lines, each an element of its own.
  return /http:\/\/localhost:8124\/#1[\w-]{43}/.exec(await page.getByRole("dialog").textContent())[0];
}

test("whoever has the link reads the copy without an account, until it is turned off", async ({ page, browser }) => {
  const user = newUser();
  const code = await setUp(page, user);
  await expect(page.getByRole("button", { name: "Share…" })).toHaveCount(0);
  const other = await newDevice(browser);
  await signIn(other, user);
  await unlock(other, code);
  await send(page, "Shared **words**");
  await expect(reply(page, "Encrypted")).toBeVisible();
  const link = await shareChat(page);
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await send(page, "Written later");
  await expect(reply(page, "Encrypted")).toHaveCount(2);

  const reader = await newDevice(browser);
  const opened = await reader.goto(link);
  expect(opened.headers()["x-robots-tag"]).toContain("noindex");
  await expect(reader).toHaveTitle("Shared chat · Phala");
  await expect(reader.getByText("Someone shared this copy. It is encrypted, and the key is in the link. Nobody has checked that the text is unchanged.")).toBeVisible();
  await expect(reader.getByText("You said: Shared words")).toBeVisible();
  await expect(reader.getByText("Written later")).toHaveCount(0);
  await expect(reader.getByText("Encrypted.", { exact: false })).toHaveCount(0);
  await reader.reload();
  await expect(reader.getByText("You said: Shared words")).toBeVisible();

  // Another of the owner's devices, which was open before the link was made, has it too, and ends it.
  await other.getByRole("button", { name: `Account: ${user}` }).click();
  await other.getByRole("menuitem", { name: "Settings" }).click();
  await other.getByRole("tab", { name: "Data", exact: true }).click();
  await other.getByRole("button", { name: "Open: Shared links" }).click();
  await expect(other.getByRole("button", { name: "Copy the link to A title from the model" })).toBeVisible();
  await other.getByRole("button", { name: "Turn off: A title from the model" }).click();
  await other.getByRole("button", { name: "Turn off", exact: true }).click();
  await expect(other.getByText("No links are active.")).toBeVisible();
  await reader.reload();
  await expect(reader.getByRole("heading", { name: "This link does not work" })).toBeVisible();
  // The same tab takes another link.
  await reader.goto(link.slice(0, -1));
  await expect(reader.getByRole("heading", { name: "This link is not complete" })).toBeVisible();
});

/** A chat with one message, its link, and what the service opened from the moment of sharing on. The device was recorded from its start. */
async function shareRecorded(page, device, text) {
  await setUp(page, newUser());
  await send(page, text);
  await expect(reply(page, "Encrypted")).toBeVisible();
  const before = device.notes.length;
  const link = await shareChat(page);
  const requests = requestsOf(device.notes.slice(before));
  const ids = requests.flatMap((request) => /\/v1\/shares\/([0-9a-f-]{36})\?/.exec(request)?.[1] ?? []);
  expect(ids).toHaveLength(1);
  return { link, requests, id: ids[0], secret: Buffer.from(new URL(link).hash.slice(2), "base64url").toString("latin1") };
}

test("a device that shares sends neither the link's secret nor a readable word of the copy", async ({ page, context }) => {
  const device = await record(context);
  const { secret, requests } = await shareRecorded(page, device, "About a pelican");
  // Once, and nothing with it, it is sealed with the chat's key for the user's other devices.
  const sent = await device.all();
  expect(sent.filter((one) => one === secret)).toHaveLength(1);
  expect(findIn(sent.filter((one) => one !== secret), secret)).toEqual([]);

  const [copy, ...more] = dataOf(device.notes, "content").filter((content) => content.includes('"sharedAt"'));
  expect(more).toEqual([]);
  for (const words of ["pelican", "A title from the model", '"sharedAt"']) {
    expect(copy).toContain(words);
    expect(findIn([...requests, ...await device.outer()], words)).toEqual([]);
  }
});

test("the page that opens a link sends the id alone", async ({ page, context, browser }) => {
  const { link, id, secret } = await shareRecorded(page, await record(context), "About a pelican");
  const reader = await newDevice(browser);
  const asked = [];
  const sockets = [];
  reader.context().on("request", (one) => asked.push(one));
  reader.on("websocket", (socket) => sockets.push(socket.url()));
  await reader.goto(link);
  await expect(reader.getByText("You said: About a pelican")).toBeVisible();
  // Half a link is told from a whole one without a question.
  await reader.goto(link.slice(0, -1));
  await expect(reader.getByRole("heading", { name: "This link is not complete" })).toBeVisible();

  const toNetwork = asked.filter((one) => /^https?:/.test(one.url()));
  const parts = toNetwork.map((one) => ({ method: one.method(), address: one.url().split("#")[0], body: one.postData() }));
  const [ours, others] = [true, false].map((own) => parts.filter(({ address }) => address.startsWith(`${SHARE_PAGE}/`) === own));
  expect(others).toEqual([{ method: "GET", address: expect.any(String), body: null }]);
  expect(addresses.map((address) => `${address}/v1/shares/${id}/content`)).toContain(others[0].address);
  // The page's own files, by their names.
  for (const { method, address, body } of ours) expect([method, new URL(address).search, body]).toEqual(["GET", "", null]);
  expect(sockets).toEqual([]);
  const sent = await Promise.all(toNetwork.map(async (one) => `${one.url().split("#")[0]}\n${JSON.stringify(await one.allHeaders())}`));
  for (const words of [secret, "pelican"]) expect(findIn(sent, words)).toEqual([]);
});

test("a chat that goes takes its links with it, and signing out offers to end them", async ({ page, browser }) => {
  const user = newUser();
  await setUp(page, user);
  await send(page, "First");
  await expect(reply(page, "Encrypted")).toBeVisible();
  const reader = await newDevice(browser);
  const ended = async (link) => {
    await reader.goto("about:blank");
    await reader.goto(link);
    await expect(reader.getByRole("heading", { name: "This link does not work" })).toBeVisible();
  };
  const first = await shareChat(page);
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await page.getByRole("button", { name: "Options for A title from the model" }).last().click();
  await page.getByText("Move to the bin", { exact: true }).click();
  await expect(page.getByText("Shared links that stop working for good: 1.")).toBeVisible();
  await page.getByRole("button", { name: "Move to the bin", exact: true }).click();
  await expect(page.getByRole("status", { name: /is in the bin/ })).toBeVisible();
  await ended(first);

  await send(page, "Second");
  await expect(reply(page, "Encrypted")).toBeVisible();
  const second = await shareChat(page);
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await page.getByRole("button", { name: `Account: ${user}` }).click();
  await page.getByText("Sign out", { exact: true }).click();
  const turnOff = page.getByRole("checkbox", { name: "Turn off 1 shared link" });
  await expect(turnOff).not.toBeChecked();
  await turnOff.click();
  await signOut(page).click();
  await expect(page.getByRole("button", { name: "Continue with RedPill" })).toBeVisible();
  await ended(second);
});

test("a chat that changed is looked at again before it is shared, and its links say where they lead", async ({ page, browser }) => {
  const user = newUser();
  const code = await setUp(page, user);
  await send(page, "Better forgotten");
  await expect(reply(page, "Encrypted")).toBeVisible();
  await send(page, "See [phala.com](https://phala.com@example.org/other)");
  await expect(reply(page, "Encrypted")).toHaveCount(2);
  await page.getByRole("button", { name: "Options for A title from the model" }).last().click();
  await page.getByRole("menuitem", { name: "Share…" }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByText("Better forgotten", { exact: true })).toBeVisible();

  const other = await newDevice(browser);
  await signIn(other, user);
  // The chats are closed here, and the service offers links.
  await expect(other.getByText("Unlock your chats", { exact: true })).toBeVisible();
  await other.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(other.getByText("Your shared links could not be checked.", { exact: false })).toBeVisible();
  await other.getByRole("button", { name: "Cancel", exact: true }).click();
  await unlock(other, code);
  await other.getByRole("button", { name: "A title from the model" }).first().click({ force: true });
  await expect(other.getByLabel("You: Better forgotten")).toBeVisible();
  await other.getByRole("button", { name: "More actions" }).first().click();
  await other.getByRole("menuitem", { name: "Delete…" }).click();
  await other.getByRole("button", { name: "Delete only this message" }).click();
  await expect(other.getByText("Message deleted")).toBeVisible();

  await sheet.getByRole("button", { name: "Create link" }).click();
  await expect(sheet.getByText("The chat has changed. Look at the new preview, then create the link.")).toBeVisible();
  await expect(sheet.getByText("Better forgotten", { exact: true })).toHaveCount(0);
  await sheet.getByRole("button", { name: "Create link" }).click();
  await expect(sheet.getByText("The link is ready.")).toBeVisible();
  const link = /http:\/\/localhost:8124\/#1[\w-]{43}/.exec(await sheet.textContent())[0];

  const reader = await newDevice(browser);
  await reader.setViewportSize({ width: 390, height: 420 });
  await reader.context().route(/example\.org/, (route) => route.fulfill({ body: "Elsewhere", contentType: "text/plain" }));
  await reader.goto(link);
  const leads = reader.getByRole("link", { name: "phala.com" });
  await leads.scrollIntoViewIfNeeded();
  await expect(reader.getByText("Someone shared this copy.", { exact: false })).toBeInViewport({ ratio: 1 });
  await leads.click();
  const question = reader.getByRole("alertdialog", { name: "Open this link?" });
  await expect(question).toContainText("A link in this copy leads to example.org.");
  await expect(question).toContainText("https://phala.com@example.org/other");
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(question).toHaveCount(0);
  // Not even for a tab of its own.
  await leads.click({ button: "middle" });
  await expect(question).toBeVisible();
  expect(reader.context().pages()).toHaveLength(1);
  const opened = reader.context().waitForEvent("page");
  await question.getByRole("button", { name: "Open link" }).click();
  await expect((await opened).getByText("Elsewhere")).toBeVisible();

  // Without a connection nobody can say which links there are.
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await page.context().setOffline(true);
  await page.getByRole("button", { name: `Account: ${user}` }).click();
  await page.getByText("Sign out", { exact: true }).click();
  await expect(page.getByText("Your shared links could not be checked.", { exact: false })).toBeVisible();
  await expect(signOut(page)).toBeEnabled();
});
