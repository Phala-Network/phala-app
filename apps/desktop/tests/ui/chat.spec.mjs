import { resolve, sep } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

/** What NSH 0.10.0 gets wrong itself: the rule, and the elements it is about. */
const KNOWN = [
  // `Command` puts the headings of its groups into the listbox, which the search field moves through.
  ["aria-required-children", /role="listbox"/],
  ["scrollable-region-focusable", /role="listbox"/],
  // `Radio` says that it is selected as well as checked.
  ["aria-allowed-attr", /role="radio"/],
];

test.beforeEach(async ({ page }) => {
  const root = resolve(import.meta.dirname, "../../.nsh/ui/chat");
  await page.route("https://chat.test/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    const path = resolve(root, pathname === "/" ? "index.html" : decodeURIComponent(pathname.slice(1)));
    if (!path.startsWith(root + sep)) return route.abort();
    await route.fulfill({ path });
  });
});

async function open(page) {
  await page.goto("https://chat.test/");
  await expect(page.getByRole("button", { name: "Encrypted. About this conversation's encryption" })).toBeVisible();
}

async function expectAccessible(page, screen) {
  const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    // Experimental: it joins the lines of a label without a space, so a name with the same words does not count.
    .disableRules(["label-content-name-mismatch"]).analyze();
  const found = violations.flatMap(({ id, help, nodes }) => nodes
    .filter(({ html }) => !KNOWN.some(([rule, element]) => rule === id && element.test(html)))
    .map(({ html }) => `${help}: ${html.slice(0, 200)}`));
  expect.soft(found, screen).toEqual([]);
}

for (const colorScheme of ["light", "dark"]) {
  test(`the screens of the chat meet WCAG 2.2 AA in ${colorScheme}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ colorScheme });
    await open(page);
    await expectAccessible(page, "a new chat");
    await page.getByRole("button", { name: "Why the orders query is slow", exact: true }).click();
    await expect(page.getByRole("button", { name: "Copy reply" }).first()).toBeVisible();
    await expectAccessible(page, "a chat");
    for (const [screen, keys, role, name] of [
      ["find in the chat", "Control+f", "textbox", /Find/],
      ["search", "Control+k", "dialog", /Search/],
      ["shortcuts", "Control+/", "dialog", /shortcuts/],
      ["settings", "Control+,", "dialog", "Settings"],
    ]) {
      await page.keyboard.press(keys);
      await expect(page.getByRole(role, { name })).toBeVisible();
      await expectAccessible(page, screen);
      await page.keyboard.press("Escape");
      await expect(page.getByRole(role, { name })).toBeHidden();
    }
    for (const button of [/^Model: /, "Encrypted. About this conversation's encryption", /^Account: /, "Options for Flat sourdough"]) {
      await page.getByRole("button", { name: button }).click();
      await expect(page.getByRole("dialog").or(page.getByRole("menu")).or(page.getByRole("listbox")).first()).toBeVisible();
      await expectAccessible(page, String(button));
      await page.keyboard.press("Escape");
    }
  });
}

test("the keyboard keeps its place when a chat leaves the list", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await open(page);
  await page.getByRole("button", { name: "Options for Flat sourdough" }).press("Enter");
  await page.getByRole("menuitem", { name: "Archive" }).press("Enter");
  await expect(page.getByRole("button", { name: "Water cycle diagram", exact: true })).toBeFocused();
  await page.getByRole("button", { name: "Undo" }).press("Enter");
  await expect(page.getByRole("textbox", { name: "Message" })).toBeFocused();
  await page.keyboard.press("Control+,");
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("textbox", { name: "Message" })).toBeFocused();
});

test("of 2,000 chats only those near the screen are drawn, and a search reads them all", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await open(page);
  await page.getByRole("button", { name: "Demo" }).click();
  await page.getByText("2,000 chats", { exact: true }).click();
  await expect(page.getByRole("button", { name: "500 messages", exact: true })).toBeVisible();
  expect(await page.getByRole("button", { name: /^Options for/ }).count()).toBeLessThan(100);
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("dialog")).toBeVisible();
  // This is in what was written, not in a title.
  await page.keyboard.type("usually 4 to 6 hours");
  await expect(page.getByRole("option", { name: /^500 messages/ })).toBeVisible();
});

test("a theme chosen in the settings colours the page at once", async ({ page }) => {
  await open(page);
  const title = page.getByText("What can I help with?");
  const color = () => title.evaluate((element) => getComputedStyle(element).color);
  const before = await color();
  await page.keyboard.press("ControlOrMeta+Comma");
  await page.getByRole("radio", { name: "Dark" }).click();
  await expect.poll(color).not.toBe(before);
});
