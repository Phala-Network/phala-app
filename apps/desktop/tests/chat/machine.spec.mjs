// The web app against a service on real hardware, checked with the vendor's own root:
// tests/chat/machine.sh. A stand-in signs people in and writes the replies there. No
// hardware proves that one, so the app must say so of each reply.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

const { releases } = JSON.parse(await readFile(process.env.CHAT_SETTINGS, "utf8"));
const encrypted = (page) => page.getByRole("button", { name: /^Encrypted\. About this conversation/ });
const button = (page, name) => page.getByRole("button", { name, exact: true });
const long = { timeout: 30_000 };

async function timed(name, task) {
  const start = performance.now();
  await task();
  console.log(`${name}: ${((performance.now() - start) / 1000).toFixed(2)} s`);
}

async function signIn(page, user) {
  await page.goto("/");
  await button(page, "Continue with RedPill").click();
  await page.getByLabel("User").fill(user);
  await button(page, "Agree").click();
}

async function send(page, text) {
  await page.getByRole("textbox", { name: "Message", exact: true }).fill(text);
  await button(page, "Send").click();
}

test("sign in, talk, leave, come back, and go on with a second device", async ({ page, browser }) => {
  const user = `user-${randomUUID().slice(0, 8)}`;
  await signIn(page, user);
  await timed("signed in, to the service being verified", () => expect(button(page, "Use a recovery code instead")).toBeVisible(long));
  await button(page, "Use a recovery code instead").click();
  const code = await page.getByText(/^([0-9A-Z]{5}-){4}[0-9A-Z]{6}$/).textContent();
  await timed("the first chats made", async () => {
    await button(page, "I have saved it").click();
    await button(page, "Not now").click(long);
    await expect(encrypted(page)).toBeVisible(long);
  });
  await timed("sent, to the whole first reply", async () => {
    await send(page, "Hello machine");
    await expect(page.getByText("You said: Hello machine")).toBeVisible(long);
  });
  await expect(page.getByRole("button", { name: "Not verified. About this reply's encryption" })).toBeVisible(long);

  await page.getByRole("button", { name: /^Model: / }).click();
  await page.getByRole("option", { name: "Slow" }).click();
  await timed("sent, to the first word of a slow reply", async () => {
    await send(page, "Count");
    await expect(page.getByText(/\bn1\b/).first()).toBeVisible(long);
  });
  const context = page.context();
  await page.close();
  const back = await context.newPage();
  await timed("opened again, to the reply that went on", async () => {
    await back.goto("/");
    await back.getByRole("button", { name: "A title from the model" }).first().click(long);
    await expect(back.getByText(/\bn3\b/).first()).toBeVisible(long);
  });
  await expect(back.getByText(/\bn1 n2 .* n60\b/)).toBeVisible(long);

  const second = await (await browser.newContext()).newPage();
  await signIn(second, user);
  await second.getByRole("textbox", { name: "Recovery code" }).fill(code, long);
  await timed("a second device, to its chats", async () => {
    await button(second, "Unlock").click();
    await button(second, "Not now").click(long);
    await second.getByRole("button", { name: "A title from the model" }).first().click(long);
    await expect(second.getByText("You said: Hello machine")).toBeVisible(long);
  });
  await expect(second.getByText(/\bn1 n2 .* n60\b/)).toBeVisible(long);
});

test("a reply of four minutes arrives over one connection, and over a lost one", async ({ page, browser }) => {
  test.setTimeout(6 * 60_000);
  const user = `user-${randomUUID().slice(0, 8)}`;
  await signIn(page, user);
  await button(page, "Create recovery code").click(long);
  const code = await page.getByText(/^([0-9A-Z]{5}-){4}[0-9A-Z]{6}$/).textContent();
  await button(page, "I have saved it").click();
  await button(page, "Not now").click(long);
  const second = await (await browser.newContext()).newPage();
  let followed = 0;
  second.on("request", (request) => { if (request.url().endsWith("/ohttp-gateway")) followed++; });

  await send(page, "Hello machine");
  await expect(page.getByText("You said: Hello machine")).toBeVisible(long);
  await page.getByRole("button", { name: /^Model: / }).click();
  await page.getByRole("option", { name: "Long" }).click();
  await send(page, "Count");
  await expect(page.getByText(/\bn1\b/).first()).toBeVisible(long);
  await signIn(second, user);
  await second.getByRole("textbox", { name: "Recovery code" }).fill(code, long);
  await button(second, "Unlock").click();
  await button(second, "Not now").click(long);
  await second.getByRole("button", { name: "A title from the model" }).first().click(long);
  await expect(second.getByText(/\bn5\b/).first()).toBeVisible(long);
  const before = followed;

  // One of the two leaves the network for a while, as on the way out of the house.
  await page.context().setOffline(true);
  await page.waitForTimeout(20_000);
  await page.context().setOffline(false);
  const all = /\bn1 n2 .* n60\b/;
  await Promise.all([page, second].map((each) => expect(each.getByText(all)).toBeVisible({ timeout: 5 * 60_000 })));
  console.log(`requests of the other device while it followed: ${followed - before}`);
});

for (const [name, wrong] of [["compose_hash", (release) => release.app.compose_hash], ["rtmr2", (release) => release.os.rtmr2], ["image_hash", (release) => release.os.image_hash]]) {
  test(`nothing is sent when the release has another ${name}`, async ({ page }) => {
    const right = wrong(releases.service[0]);
    let changed = 0;
    await page.route("**/*.js", async (route) => {
      const response = await route.fetch();
      const text = await response.text();
      if (text.includes(right)) changed++;
      await route.fulfill({ response, body: text.replaceAll(right, right.replace(/^./, (digit) => digit === "0" ? "1" : "0")) });
    });
    const sealed = [];
    page.on("request", (request) => { if (request.method() === "POST" && request.url().endsWith("/ohttp-gateway")) sealed.push(request); });
    await signIn(page, `user-${randomUUID().slice(0, 8)}`);
    await expect(page.getByText("This is not a version that Phala has released, so nothing was sent.")).toBeVisible(long);
    expect(changed).toBeGreaterThan(0);
    // Only the question for the proof, which carries nothing.
    expect(sealed).toHaveLength(1);
  });
}
