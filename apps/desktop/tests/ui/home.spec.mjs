import { resolve, sep } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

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
};
const button = (page, name) => page.getByRole("button", { name, exact: true });
const card = (page, name) => page.getByRole("group", { name, exact: true });
const box = (page) => page.getByRole("textbox", { name: "Message" });
const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test("the app opens with the message box and everything of the proxy in sight", async ({ page }) => {
  await open(page);
  await expect(box(page)).toBeFocused();
  for (const name of ["Protection", "Agents", "Local API", "Usage"]) await expect(card(page, name)).toBeInViewport({ ratio: 1 });
  await expect(card(page, "Usage")).toContainText("62% left");
  await expect(card(page, "Agents")).toContainText("2 connected");
  await card(page, "Protection").getByRole("switch").click();
  await expect(card(page, "Protection")).toContainText("the Local API refuses requests");
  await expect(card(page, "Local API")).toContainText("Unavailable");
});

test("a message turns the home into the chat, and New chat brings the home back", async ({ page }) => {
  await open(page);
  // Until then a message waits as a draft.
  await expect(page.getByRole("button", { name: /^Encrypted/ })).toBeVisible();
  await box(page).fill("Hello");
  await page.keyboard.press("Enter");
  await expect(button(page, "Copy reply")).toBeVisible({ timeout: 20_000 });
  await expect(card(page, "Usage")).toHaveCount(0);
  await page.getByRole("button", { name: /^Agents: / }).click();
  await expect(page.getByRole("region", { name: "Agents" })).toBeVisible();
  await button(page, "New chat").first().click();
  await expect(card(page, "Usage")).toBeVisible();
  await expect(box(page)).toBeFocused();
});

test("the account menu says what is left, in the app also what this session used", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: /^Account: / }).click();
  await expect(page.getByRole("group", { name: /^62% left, Pro · Resets / })).toBeVisible();
  await expect(page.getByRole("group", { name: "Current session: 42 requests · $0.84" })).toBeVisible();
  await page.getByRole("menuitem", { name: "Usage" }).click();
  await expect(page.getByRole("radio", { name: "Usage" })).toBeChecked();
  await open(page, { app: "chat" });
  await page.getByRole("button", { name: /^Account: / }).click();
  await expect(page.getByRole("group", { name: /^62% left/ })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Usage" })).toHaveCount(0);
});

test("a draft survives a look at the tools", async ({ page }) => {
  await open(page);
  await box(page).fill("Half a thought");
  await card(page, "Agents").getByRole("button", { name: "Agents", exact: true }).click();
  await expect(page.getByRole("region", { name: "Agents" })).toBeVisible();
  await button(page, "New chat").first().click();
  await expect(box(page)).toHaveValue("Half a thought");
});

test("a temporary chat and a project's chat have no cards", async ({ page }) => {
  await open(page);
  await button(page, "Start a temporary chat").click();
  await expect(box(page)).toBeVisible();
  await expect(card(page, "Usage")).toHaveCount(0);
  await button(page, "Options for Home renovation").click();
  await page.getByRole("menuitem", { name: "New chat" }).click();
  await expect(page.getByText("Home renovation", { exact: true }).last()).toBeVisible();
  await expect(box(page)).toBeVisible();
  await expect(card(page, "Usage")).toHaveCount(0);
});

test("what is wrong comes first, with the way out", async ({ page }) => {
  await open(page, { scene: "fault" });
  await expect(page.getByRole("alert").filter({ hasText: "Verification failed" })).toBeVisible();
  await expect(card(page, "Local API")).toContainText("Unavailable");
  await open(page, { scene: "stopped" });
  await page.getByRole("button", { name: /Start.*Service/ }).click();
  await expect(card(page, "Protection")).toContainText("Protected");
});

test("without a tool there is one offer and no switch", async ({ page }) => {
  await open(page, { scene: "idle" });
  await expect(card(page, "Usage")).toContainText("62% left");
  await expect(page.getByRole("switch")).toHaveCount(0);
  await expect(button(page, "Start protection")).toBeVisible();
  await button(page, "Connect Claude Code").click();
  await expect(card(page, "Agents").getByRole("switch", { name: /Claude Code/ })).toBeChecked();
});

test("who only chats can put the offer away for good", async ({ page }) => {
  await open(page, { scene: "chat" });
  await button(page, "Not now").click();
  await expect(card(page, "Suggestions")).toBeVisible();
  await page.reload();
  await expect(card(page, "Suggestions")).toBeVisible();
  await expect(button(page, "Not now")).toHaveCount(0);
});

test("a proxy user who is not signed in to Chat keeps everything", async ({ page }) => {
  await open(page, { scene: "old" });
  await expect(card(page, "Protection").getByRole("switch")).toBeChecked();
  await expect(card(page, "Local API")).toContainText("Available");
  await page.getByRole("button", { name: /^Agents: / }).click();
  await expect(page.getByRole("region", { name: "Agents" })).toBeVisible();
  await page.getByRole("radio", { name: "Usage" }).or(page.getByRole("tab", { name: "Usage" })).or(button(page, "Usage")).first().click();
  await expect(page.getByRole("region", { name: "Usage" }).or(page.getByRole("heading", { name: "Usage" })).first()).toBeVisible();
});

test("an idea fills the box and sends nothing; chats to go on with show where the list does not", async ({ page }) => {
  await open(page, { app: "chat", width: 1280 });
  await button(page, "Show me the quadratic formula with an example").click();
  await expect(box(page)).toHaveValue("Show me the quadratic formula with an example");
  await expect(box(page)).toBeFocused();
  await expect(card(page, "Recents")).toHaveCount(0);
  await button(page, "Show or hide the sidebar").click();
  await expect(card(page, "Recents")).toBeVisible();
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
  await page.reload();
  await expect(box(page)).toBeVisible();
  await expect(button(page, "Search chats")).toBeHidden();
});

for (const [app, widths] of [["home", [720, 1052, 1920]], ["chat", [360, 768, 1920]]]) {
  test(`${app} fits every width`, async ({ page }) => {
    for (const width of widths) {
      await open(page, { app, width });
      await expect(box(page)).toBeInViewport({ ratio: 1 });
      await expect(card(page, app === "home" ? "Usage" : "Plan")).toBeVisible();
      expect(await overflow(page), `${width}`).toBeLessThanOrEqual(0);
    }
  });
}

for (const theme of ["light", "dark"]) {
  test(`the home meets WCAG 2.2 AA in ${theme}`, async ({ page }) => {
    for (const scene of ["home", "off", "fault", "idle", "old"]) {
      await open(page, { scene, theme });
      await expect(card(page, "Usage")).toBeVisible();
      const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).disableRules(["label-content-name-mismatch"]).analyze();
      expect.soft(violations.flatMap(({ help, nodes }) => nodes.map(({ html }) => `${help}: ${html.slice(0, 200)}`)), scene).toEqual([]);
    }
  });
}
