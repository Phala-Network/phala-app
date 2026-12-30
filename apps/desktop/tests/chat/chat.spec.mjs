// The web app as it is, against the chat service as it is. Every browser context is
// a device of its own.
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

const newUser = () => `user-${randomUUID().slice(0, 8)}`;
const encrypted = (page) => page.getByRole("button", { name: /^Encrypted\. About this conversation/ });
const composer = (page) => page.getByRole("textbox", { name: "Message", exact: true });
const errors = [];

test.beforeEach(({ context }) => {
  errors.length = 0;
  context.on("weberror", (event) => errors.push(event.error().message));
});
test.afterEach(() => expect(errors).toEqual([]));

async function signIn(page, user, provider = "RedPill") {
  await page.goto("/");
  await page.getByRole("button", { name: `Continue with ${provider}` }).click();
  await page.getByLabel("User").fill(user);
  await page.getByRole("button", { name: "Agree" }).click();
}

/** Makes the user's first chats, and returns the recovery code. */
async function setUp(page, user, provider) {
  await signIn(page, user, provider);
  await page.getByRole("button", { name: "Create" }).click();
  const code = await page.getByText(/^([0-9A-Z]{5}-){4}[0-9A-Z]{6}$/).textContent();
  await page.getByRole("button", { name: "I saved it" }).click();
  await page.getByRole("button", { name: "Not now" }).click();
  await expect(encrypted(page)).toBeVisible();
  return code;
}

async function unlock(page, code) {
  await page.getByRole("textbox", { name: "Recovery code" }).fill(code);
  await page.getByRole("button", { name: "Unlock" }).click();
  await page.getByRole("button", { name: "Not now" }).click();
}

async function useModel(page, name) {
  await page.getByRole("button", { name: /model/i }).first().click();
  await page.getByText(name, { exact: true }).last().click();
}

async function send(page, text) {
  await composer(page).fill(text);
  await page.getByRole("button", { name: "Send", exact: true }).click();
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
  await second.close();

  await page.reload();
  await expect(page.getByText("You said: And hello from the second")).toBeVisible();
});
