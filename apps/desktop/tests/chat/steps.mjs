// What a person does in the web app, for the tests in all browsers.
import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";

export const newUser = () => `user-${randomUUID().slice(0, 8)}`;
export const encrypted = (page) => page.getByRole("button", { name: /^Encrypted\. About this conversation/ });
export const composer = (page) => page.getByRole("textbox", { name: "Message", exact: true });
export const reply = (page, state) => page.getByRole("button", { name: `${state}. About this reply` });

export async function signIn(page, user, provider = "RedPill") {
  await page.goto("/");
  await page.getByRole("button", { name: `Continue with ${provider}` }).click();
  await page.getByLabel("User", { exact: true }).fill(user);
  await page.getByRole("button", { name: "Agree" }).click();
}

/** Where passkeys do not work, the code is the only way. */
export const withCode = (page) => page.getByRole("button", { name: /^(Use a recovery code instead|Create recovery code)$/ });
export const recoveryCode = (page) => page.getByText(/^([0-9A-Z]{5}-){4}[0-9A-Z]{6}$/).textContent();

/** Playwright's WebKit has no passkeys, so there the app must not offer one. */
export async function declinePasskey(page) {
  if (page.context().browser().browserType().name() !== "webkit") return page.getByRole("button", { name: "Not now" }).click();
  await expect(encrypted(page)).toBeVisible();
  await expect(page.getByRole("button", { name: "Not now" })).toHaveCount(0);
}

/** Makes the user's first chats, and returns the recovery code. */
export async function setUp(page, user, provider) {
  await signIn(page, user, provider);
  await withCode(page).click();
  const code = await recoveryCode(page);
  await page.getByRole("button", { name: "I have saved it" }).click();
  await declinePasskey(page);
  await expect(encrypted(page)).toBeVisible();
  return code;
}

export async function unlock(page, code) {
  await page.getByRole("textbox", { name: "Recovery code" }).fill(code);
  await page.getByRole("button", { name: "Unlock" }).click();
  await declinePasskey(page);
}

export async function useModel(page, name) {
  await page.getByRole("button", { name: /^Model: / }).click();
  await page.getByRole("option", { name }).click();
}

export async function send(page, text) {
  await composer(page).fill(text);
  await page.getByRole("button", { name: "Send", exact: true }).click();
}
