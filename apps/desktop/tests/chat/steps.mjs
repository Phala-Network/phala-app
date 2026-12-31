// What a person does in the web app, for the tests in all browsers.
import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";

export const newUser = (kind = "user") => `${kind}-${randomUUID().slice(0, 8)}`;
export const encrypted = (page) => page.getByRole("button", { name: /^Encrypted\. About this conversation/ });
export const composer = (page) => page.getByRole("textbox", { name: "Message", exact: true });
export const reply = (page, state) => page.getByRole("button", { name: `${state}. About this reply` });

/** On the provider's page. What pays is asked there by Phala alone. */
export async function agree(page, user, { workspace, funding } = {}) {
  await page.getByLabel("User", { exact: true }).fill(user);
  if (workspace) await page.getByLabel("Workspace").selectOption(workspace);
  if (funding) await page.getByLabel("Pay with").selectOption(funding);
  await page.getByRole("button", { name: "Agree" }).click();
}

export async function signIn(page, user, provider = "RedPill", choice = undefined) {
  await page.goto("/");
  await page.getByRole("button", { name: `Continue with ${provider}` }).click();
  await agree(page, user, choice);
}

/** Where passkeys do not work, the code is the only way. */
export const withCode = (page) => page.getByRole("button", { name: /^(Use a recovery code instead|Create recovery code)$/ });
export const recoveryCode = (page) => page.getByText(/^([0-9A-Z]{5}-){4}[0-9A-Z]{6}$/).textContent();

/** Ends the step of the code: the words change once it was copied or saved. */
export const CODE_KEPT = /^(I wrote it down|I have saved it|Continue)$/;

/** Playwright's WebKit has no passkeys, so there the app must not offer one. */
export async function declinePasskey(page) {
  if (page.context().browser().browserType().name() !== "webkit") return page.getByRole("button", { name: "Not now" }).click();
  await expect(encrypted(page)).toBeVisible();
  await expect(page.getByRole("button", { name: "Not now" })).toHaveCount(0);
}

/** Makes the user's first chats, and returns the recovery code. */
export async function setUp(page, user, provider, choice) {
  await signIn(page, user, provider, choice);
  return firstChats(page);
}

export async function firstChats(page) {
  await withCode(page).click();
  const code = await recoveryCode(page);
  await page.getByRole("button", { name: CODE_KEPT }).click();
  await declinePasskey(page);
  await expect(encrypted(page)).toBeVisible();
  return code;
}

/** From the page of locked chats to the first step of new ones. */
export async function startNewChats(page, lost = "Lost your recovery code?") {
  await page.getByRole("button", { name: lost }).click();
  await page.getByRole("button", { name: "Start new chats" }).click();
}

/** `opens`: the code is taken. */
export async function unlock(page, code, opens = true) {
  // A passkey that works here comes first.
  await page.getByRole("button", { name: "Use recovery code" }).or(page.getByRole("textbox", { name: "Recovery code" })).waitFor();
  if (await page.getByRole("button", { name: "Use recovery code" }).isVisible()) await page.getByRole("button", { name: "Use recovery code" }).click();
  await page.getByRole("textbox", { name: "Recovery code" }).fill(code);
  await page.getByRole("button", { name: "Unlock" }).click();
  if (opens) await declinePasskey(page);
}

export async function useModel(page, name) {
  await page.getByRole("button", { name: /^Model: / }).click();
  const model = page.getByRole("option", { name });
  // A click that itself scrolls a list that still slides in sends Firefox no event at all, and says it worked.
  await model.scrollIntoViewIfNeeded();
  await model.click();
}

export async function send(page, text) {
  await composer(page).fill(text);
  await page.getByRole("button", { name: "Send", exact: true }).click();
}
