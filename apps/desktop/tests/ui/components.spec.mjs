import { resolve, sep } from "node:path";
import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  const root = resolve(import.meta.dirname, "../../.nsh/ui/preview");
  await page.route("https://preview.test/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    const path = resolve(root, pathname === "/" ? "index.html" : decodeURIComponent(pathname.slice(1)));
    if (!path.startsWith(root + sep)) return route.abort();
    await route.fulfill({ path });
  });
  await page.goto("https://preview.test/");
  await expect(page.getByRole("heading", { name: "PAP components" })).toBeVisible();
});

for (const theme of ["Light", "Dark"]) {
  test(`Shared components in ${theme} mode`, async ({ page }) => {
    const option = page.getByRole("radio", { name: theme, exact: true });
    await option.click();
    await expect(option).toBeChecked();
    await page.mouse.move(0, 0);
    await expect(page).toHaveScreenshot(`components-${theme.toLowerCase()}.png`);
  });
}

test("keyboard, form values and modal dismissal at narrow width", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("button", { name: "Saving…" })).toBeDisabled();
  await expect(page.getByRole("switch", { name: "Managed by policy" })).toBeDisabled();
  const toggle = page.getByRole("switch", { name: "Enable connection" });
  await toggle.press("Space");
  await expect(toggle).not.toBeChecked();
  await page.getByRole("textbox", { name: "Profile name" }).fill("Work");
  await page.getByRole("combobox", { name: "Provider" }).click();
  await page.getByRole("option", { name: "Phala", exact: true }).click();
  await page.getByRole("button", { name: "Open dialog" }).press("Enter");
  const dialog = page.getByRole("dialog", { name: "Connection details" });
  await expect(dialog.getByText("Work")).toBeInViewport();
  await expect(dialog.getByText("phala", { exact: true })).toBeInViewport();
  await expect(dialog.getByText("Connection disabled")).toBeInViewport();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test("a dialog comes in and goes where it stands", async ({ page }) => {
  await page.evaluate(() => {
    const tops = (globalThis.dialogTops = []);
    const look = () => {
      const box = document.querySelector('[role="dialog"]')?.getBoundingClientRect();
      if (box) tops.push(box.top + box.height / 2);
      requestAnimationFrame(look);
    };
    look();
  });
  await page.getByRole("button", { name: "Open dialog" }).click();
  const dialog = page.getByRole("dialog", { name: "Connection details" });
  await expect(dialog.getByRole("button").first()).toBeInViewport({ ratio: 1 });
  await page.waitForTimeout(400);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  const tops = await page.evaluate(() => globalThis.dialogTops);
  expect(tops.length).toBeGreaterThan(5);
  expect(Math.max(...tops) - Math.min(...tops)).toBeLessThan(2);
});

test("model copy stays separate from price clicks and keyboard activation", async ({ page }) => {
  const table = page.getByRole("table", { name: "Chat models" });
  await expect(table.getByRole("row")).toHaveCount(2);
  const copy = table.getByRole("button", { name: "Copy phala/chat" });
  const id = await table.getByText("phala/chat", { exact: true }).boundingBox();
  const action = await copy.boundingBox();
  const gap = action.x - (id.x + id.width);
  expect(gap).toBeGreaterThanOrEqual(0);
  expect(gap).toBeLessThanOrEqual(8);
  expect(Math.abs(action.y + action.height / 2 - (id.y + id.height / 2))).toBeLessThanOrEqual(2);
  await copy.press("Enter");
  await expect(page.getByText("Selected for copy: phala/chat")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await table.getByText("$1.00", { exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Model details" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await table.getByRole("button", { name: "Example. View details" }).press("Space");
  await expect(page.getByRole("dialog", { name: "Model details" })).toBeVisible();
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("fields have room for a finger, and text that Safari does not zoom in on", async ({ page }) => {
    const height = async (locator) => (await locator.boundingBox()).height;
    const name = page.getByRole("textbox", { name: "Profile name" });
    const provider = page.getByRole("combobox", { name: "Provider" });
    await expect(name).toHaveCSS("font-size", "16px");
    expect(await height(name.locator(".."))).toBe(44);
    expect(await height(provider)).toBe(44);
    await provider.tap();
    expect(await height(page.getByRole("option", { name: "Phala" }))).toBeGreaterThanOrEqual(44);
  });
});
