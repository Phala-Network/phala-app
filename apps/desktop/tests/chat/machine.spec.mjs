// The web app against a service on real hardware, checked with the vendor's own root:
// tests/chat/machine.sh. A stand-in signs people in and writes the replies there. No
// hardware proves that one, so the app must say so of each reply.
import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { CODE_KEPT, declinePasskey, encrypted, newUser, recoveryCode, send, setUp, signIn, unlock, useModel, withCode } from "./steps.mjs";

const { releases } = JSON.parse(await readFile(process.env.CHAT_SETTINGS, "utf8"));

async function timed(name, task) {
  const start = performance.now();
  await task();
  console.log(`${name}: ${((performance.now() - start) / 1000).toFixed(2)} s`);
}

test("sign in, talk, leave, come back, and go on with a second device", async ({ page, browser }) => {
  const user = newUser();
  await signIn(page, user);
  await timed("signed in, to the service being verified", () => expect(withCode(page)).toBeVisible());
  await withCode(page).click();
  const code = await recoveryCode(page);
  await timed("the first chats made", async () => {
    await page.getByRole("button", { name: CODE_KEPT }).click();
    await declinePasskey(page);
    await expect(encrypted(page)).toBeVisible();
  });
  await timed("sent, to the whole first reply", async () => {
    await send(page, "Hello machine");
    await expect(page.getByText("You said: Hello machine")).toBeVisible();
  });
  await expect(page.getByRole("button", { name: /^(Not verified|Not proven)\. About this reply/ })).toBeVisible();

  await useModel(page, "Slow");
  await timed("sent, to the first word of a slow reply", async () => {
    await send(page, "Count");
    await expect(page.getByText(/\bn1\b/).first()).toBeVisible();
  });
  const context = page.context();
  await page.close();
  const back = await context.newPage();
  await timed("opened again, to the reply that went on", async () => {
    await back.goto("/");
    await back.getByRole("button", { name: "A title from the model" }).first().click({ force: true });
    await expect(back.getByText(/\bn3\b/).first()).toBeVisible();
  });
  await expect(back.getByText(/\bn1 n2 .* n60\b/)).toBeVisible();

  const second = await (await browser.newContext()).newPage();
  await signIn(second, user);
  await expect(second.getByRole("textbox", { name: "Recovery code" })).toBeVisible();
  await timed("a second device, to its chats", async () => {
    await unlock(second, code);
    await second.getByRole("button", { name: "A title from the model" }).first().click({ force: true });
    await expect(second.getByText("You said: Hello machine")).toBeVisible();
  });
  await expect(second.getByText(/\bn1 n2 .* n60\b/)).toBeVisible();
});

test("a reply of four minutes arrives over one connection, and over a lost one", async ({ page, browser }) => {
  test.setTimeout(6 * 60_000);
  const user = newUser();
  const code = await setUp(page, user);
  const second = await (await browser.newContext()).newPage();
  let followed = 0;
  second.on("request", (request) => { if (request.url().endsWith("/ohttp-gateway")) followed++; });

  await send(page, "Hello machine");
  await expect(page.getByText("You said: Hello machine")).toBeVisible();
  await useModel(page, "Long");
  await send(page, "Count");
  await expect(page.getByText(/\bn1\b/).first()).toBeVisible();
  await signIn(second, user);
  await unlock(second, code);
  await second.getByRole("button", { name: "A title from the model" }).first().click({ force: true });
  await expect(second.getByText(/\bn5\b/).first()).toBeVisible();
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
    // Each machine runs a release of its own.
    const rights = new Set(releases.service.map(wrong));
    let changed = 0;
    await page.route("**/*.js", async (route) => {
      const response = await route.fetch();
      let body = await response.text();
      for (const right of rights) {
        if (body.includes(right)) changed++;
        body = body.replaceAll(right, right.replace(/^./, (digit) => digit === "0" ? "1" : "0"));
      }
      await route.fulfill({ response, body });
    });
    const sealed = [];
    page.on("request", (request) => { if (request.method() === "POST" && request.url().endsWith("/ohttp-gateway")) sealed.push(request); });
    await signIn(page, newUser());
    await expect(page.getByText("This is not a version that Phala has released, so nothing was sent.")).toBeVisible();
    expect(changed).toBeGreaterThan(0);
    // Only the question for the proof, which carries nothing.
    expect(sealed).toHaveLength(1);
  });
}
