import { resolve, sep } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

/** On a busy machine the app takes longer to start than a check waits. */
const started = (page) => expect(page.getByRole("button").first()).toBeVisible({ timeout: 20_000 });
const open = async (page, { app = "home", scene = "home", width = 1052, height = 844, theme = "light" } = {}) => {
  const root = resolve(import.meta.dirname, "../../.nsh/ui", app);
  await page.route("https://home.test/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    const path = resolve(root, pathname === "/" ? "index.html" : decodeURIComponent(pathname.slice(1)));
    if (!path.startsWith(root + sep)) return route.abort();
    await route.fulfill({ path });
  });
  await page.setViewportSize({ width, height });
  await page.emulateMedia({ colorScheme: theme });
  await page.goto(`https://home.test/?scene=${scene}&theme=${theme}&lang=en`);
  await started(page);
};
const reload = async (page) => { await page.reload(); await started(page); };
const button = (page, name) => page.getByRole("button", { name, exact: true });
const box = (page) => page.getByRole("textbox", { name: "Message" });
const place = (page) => page.getByRole("button", { name: /^Protection: / });
/** The switch on a page of the app, and the same one in the sidebar. */
const main = (page) => page.getByRole("region").getByRole("switch", { name: "Protection", exact: true });
const beside = (page) => page.getByRole("navigation").getByRole("switch", { name: "Protection", exact: true });
const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test("a new chat has the message box and nothing else to press", async ({ page }) => {
  for (const app of ["home", "chat"]) {
    await open(page, { app });
    await expect(box(page)).toBeFocused();
    await expect(page.getByRole("region").getByRole("switch")).toHaveCount(0);
    await expect(page.getByRole("group", { name: /Suggestions|Usage|Agents|Plan/ })).toHaveCount(0);
  }
  await expect(place(page)).toHaveCount(0);
});

test("Protection governs the agents and the Local API, with all of them and the usage one press away", async ({ page }) => {
  await open(page);
  await place(page).click();
  await expect(page.getByRole("region", { name: "Protection", exact: true })).toBeVisible();
  await expect(page.getByRole("switch", { name: /Claude Code/ })).toBeChecked();
  await expect(button(page, "Copy Endpoint")).toBeEnabled();
  await expect(page.getByRole("group", { name: "Usage in this session" })).toContainText("42");
  await main(page).click();
  await expect(main(page)).not.toBeChecked();
  await expect(place(page)).toHaveAccessibleName("Protection: Not protected");
  await expect(page.getByText("Not detected")).toHaveCount(0);
  await button(page, "View all agents").click();
  await expect(page.getByText("Not detected")).toBeVisible();
  // Its switch is beside the page, or in its header where the sidebar is away.
  await expect(main(page)).toHaveCount(0);
  await expect(beside(page)).not.toBeChecked();
  await page.keyboard.press("Control+Shift+S");
  await expect(beside(page)).toBeHidden();
  await expect(main(page)).not.toBeChecked();
  await page.keyboard.press("Control+Shift+S");
  await place(page).click();
  await button(page, "View all usage").click();
  await expect(page.getByRole("region", { name: "Usage", exact: true })).toBeVisible();
  await button(page, "Models").click();
  await expect(page.getByText("Kimi K3.1 Pro")).toBeVisible();
});

test("the pages of Protection unfold under it, and are put away by the arrow", async ({ page }) => {
  await open(page);
  const arrow = button(page, "Pages of Protection");
  const under = (name) => page.getByRole("button", { name, exact: true });
  await expect(arrow).toHaveAttribute("aria-expanded", "false");
  await expect(under("Agents")).toHaveCount(0);
  // The arrow leaves the chat where it is.
  await arrow.press("Enter");
  await expect(under("Models")).toBeVisible();
  await expect(box(page)).toBeVisible();
  await arrow.click();
  await expect(under("Models")).toHaveCount(0);
  await place(page).click();
  await expect(arrow).toHaveAttribute("aria-expanded", "true");
  await button(page, "View all agents").click();
  await expect(under("Agents")).toHaveAttribute("aria-current", "page");
  await expect(place(page)).not.toHaveAttribute("aria-current", "page");
  await arrow.click();
  await expect(place(page)).toHaveAttribute("aria-current", "page");
  // The account menu leads to the same usage, and the last choice stays on the device.
  await page.getByRole("button", { name: /^Account: / }).click();
  await page.getByRole("menuitem", { name: /^Usage/ }).click();
  await expect(under("Usage")).toHaveAttribute("aria-current", "page");
  await button(page, "New chat").first().click();
  await reload(page);
  await expect(under("Usage")).toBeVisible();
  await arrow.click();
  await reload(page);
  await expect(box(page)).toBeVisible();
  await expect(arrow).toHaveAttribute("aria-expanded", "false");
});

test("the switch in the sidebar turns Protection off and on, and leaves the page and the menu as they are", async ({ page }) => {
  await open(page);
  await expect(beside(page)).toBeChecked();
  await beside(page).press("Space");
  await expect(beside(page)).not.toBeChecked();
  await expect(place(page)).toHaveAccessibleName("Protection: Not protected");
  await expect(box(page)).toBeVisible();
  await expect(button(page, "Pages of Protection")).toHaveAttribute("aria-expanded", "false");
  await place(page).click();
  await expect(main(page)).not.toBeChecked();
  await beside(page).click();
  await expect(main(page)).toBeChecked();
});

test("a message turns the home into a chat, and New chat brings the home back", async ({ page }) => {
  await open(page);
  // Until then a message waits as a draft.
  await expect(page.getByRole("button", { name: /^Encrypted/ })).toBeVisible();
  await box(page).fill("Hello");
  await page.keyboard.press("Enter");
  await expect(button(page, "Copy reply")).toBeVisible({ timeout: 20_000 });
  await place(page).click();
  await expect(main(page)).toBeVisible();
  await button(page, "New chat").first().click();
  await expect(button(page, "Copy reply")).toHaveCount(0);
  await expect(box(page)).toBeFocused();
});

test("the account menu says what is left, in the app on the way to Usage", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: /^Account: / }).click();
  await page.getByRole("menuitem", { name: "Usage, 62% left" }).click();
  await expect(page.getByRole("region", { name: "Usage" })).toContainText("Usage history");
  await open(page, { app: "chat" });
  await page.getByRole("button", { name: /^Account: / }).click();
  await expect(page.getByRole("menuitem", { name: "Billing, 62% left" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /^Usage/ })).toHaveCount(0);
});

test("a draft survives a look at Protection", async ({ page }) => {
  await open(page);
  await box(page).fill("Half a thought");
  await place(page).click();
  await expect(main(page)).toBeVisible();
  await button(page, "New chat").first().click();
  await expect(box(page)).toHaveValue("Half a thought");
});

test("the app opens with the page that was open last", async ({ page }) => {
  await open(page);
  await place(page).click();
  await expect(main(page)).toBeVisible();
  await reload(page);
  await expect(main(page)).toBeVisible();
  await button(page, "New chat").first().click();
  await reload(page);
  await expect(box(page)).toBeFocused();
  await expect(main(page)).toHaveCount(0);
});

test("what is wrong shows beside a new chat, also without the sidebar, and its page has the way out", async ({ page }) => {
  for (const scene of ["fault", "tool", "stopped"]) {
    await open(page, { scene });
    await expect(place(page), scene).toHaveAccessibleName("Protection: Needs attention");
  }
  await page.keyboard.press("Control+Shift+S");
  await button(page, "Show or hide the sidebar, Protection needs your attention").click();
  await place(page).click();
  await page.getByRole("button", { name: /Start.*Service/ }).click();
  await expect(place(page)).toHaveAccessibleName("Protection: Protected");
  await expect(main(page)).toBeChecked();
});

test("a failed check is said with its reason, and Protection can be turned off", async ({ page }) => {
  await open(page, { scene: "fault" });
  await place(page).click();
  await expect(page.getByRole("region", { name: "Protection status" })).toContainText("Check did not pass");
  await main(page).click();
  await expect(main(page)).not.toBeChecked();
});

test("who never set the proxy up sees no offer in a new chat, and the first steps on its page", async ({ page }) => {
  await open(page, { scene: "chat" });
  await expect(page.getByText("Add a profile")).toHaveCount(0);
  await place(page).click();
  await expect(page.getByRole("button", { name: /Add Profile/ }).first()).toBeVisible();
});

test("who updates from the app without Chat lands on Protection and needs no chat account", async ({ page }) => {
  await open(page, { scene: "old" });
  await expect(main(page)).toBeChecked();
  await expect(page.getByRole("switch", { name: /Claude Code/ })).toBeEnabled();
  await button(page, "Usage").click();
  await expect(page.getByRole("region", { name: "Usage" })).toContainText("Usage history");
  await button(page, "Settings").first().click();
  await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();
  // Chat is one press away, and stays the choice.
  await button(page, "New chat").click();
  await expect(page.getByRole("button", { name: /RedPill/ })).toBeVisible();
  await reload(page);
  await expect(page.getByRole("button", { name: /RedPill/ })).toBeVisible();
  await place(page).click();
  await expect(main(page)).toBeChecked();
});

test("a fresh install starts with the sign-in page, and Protection works without it", async ({ page }) => {
  await open(page, { scene: "first" });
  await expect(page.getByRole("button", { name: /RedPill/ })).toBeVisible();
  await expect(main(page)).toBeHidden();
  await place(page).click();
  await expect(page.getByRole("button", { name: /Add Profile/ }).first()).toBeEnabled();
});

test("signing out of Chat leaves the sidebar and Protection", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: /Alex Chen/ }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: /RedPill/ })).toBeVisible();
  await place(page).click();
  await main(page).click();
  await expect(main(page)).not.toBeChecked();
});

test("on a phone the list is a menu, which Escape closes", async ({ page }) => {
  await open(page, { app: "chat", width: 390 });
  const menu = page.getByRole("dialog", { name: "Chats" });
  await button(page, "Open sidebar").click();
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await button(page, "Open sidebar").click();
  await menu.getByRole("button", { name: "Why the orders query is slow", exact: true }).click();
  await expect(menu).toBeHidden();
  await expect(page.getByRole("button", { name: "Copy reply" }).first()).toBeVisible();
});

test("the sidebar goes away by key and stays away", async ({ page }) => {
  await open(page);
  await expect(box(page)).toBeFocused();
  await page.keyboard.press("Control+Shift+S");
  await expect(button(page, "Search chats")).toBeHidden();
  await reload(page);
  await expect(box(page)).toBeVisible();
  await expect(button(page, "Search chats")).toBeHidden();
});

for (const [app, widths] of [["home", [720, 1052, 1920]], ["chat", [360, 768, 1920]]]) {
  test(`${app} fits every width`, async ({ page }) => {
    for (const width of widths) {
      await open(page, { app, width });
      await expect(box(page)).toBeInViewport({ ratio: 1 });
      expect(await overflow(page), `${width}`).toBeLessThanOrEqual(0);
      if (app === "chat") continue;
      await place(page).click();
      await expect(main(page)).toBeInViewport({ ratio: 1 });
      expect(await overflow(page), `Protection, ${width}`).toBeLessThanOrEqual(0);
      await button(page, "New chat").first().click(); // It would open with Protection again.
    }
  });
}

for (const theme of ["light", "dark"]) {
  test(`the home and Protection meet WCAG 2.2 AA in ${theme}`, async ({ page }) => {
    const check = async (screen) => {
      const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).disableRules(["label-content-name-mismatch"]).analyze();
      expect.soft(violations.flatMap(({ id, help, nodes }) => nodes
        // `Radio` of NSH says that it is selected as well as checked.
        .filter(({ html }) => !(id === "aria-allowed-attr" && html.includes('role="radio"'))).map(({ html }) => `${help}: ${html.slice(0, 200)}`)), screen).toEqual([]);
    };
    for (const scene of ["home", "off", "fault", "chat"]) {
      await open(page, { scene, theme });
      await expect(box(page)).toBeVisible();
      if (scene === "home") await check("a new chat");
      await place(page).click();
      await expect(box(page)).toHaveCount(0);
      await check(scene);
      await button(page, "New chat").first().click();
    }
  });
}
