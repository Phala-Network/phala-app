import { readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { fakeVoices, LOCAL } from "./voices.mjs";

/** On a busy machine the app takes longer to start than a check waits. */
const started = (page) => expect(page.getByRole("button").first()).toBeVisible({ timeout: 20_000 });
const open = async (page, { app = "home", scene = "home", phase = "", width = 1052, height = 844, theme = "light" } = {}) => {
  const root = resolve(import.meta.dirname, "../../.nsh/ui", app);
  await page.route("https://home.test/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    const path = resolve(root, pathname === "/" ? "index.html" : decodeURIComponent(pathname.slice(1)));
    if (!path.startsWith(root + sep)) return route.abort();
    await route.fulfill({ path });
  });
  await page.setViewportSize({ width, height });
  await page.emulateMedia({ colorScheme: theme });
  await page.goto(`https://home.test/?scene=${scene}&theme=${theme}&lang=en&phase=${phase}`);
  await started(page);
};
const reload = async (page) => { await page.reload(); await started(page); };
const button = (page, name) => page.getByRole("button", { name, exact: true });
const search = (page) => page.getByRole("button", { name: /^Search chats/ });
const box = (page) => page.getByRole("textbox", { name: "Message" });
/** Its button is for the keyboard; the pointer meets the row around it, so a click is forced through, on the name. */
const NAME = { force: true, position: { x: 40, y: 12 } };
const place = (page) => page.getByRole("button", { name: /^Protection: / });
/** A forced click does not wait for a sidebar that still slides in, and would meet nothing left of the window. */
const openPlace = async (page) => {
  await expect(place(page)).toBeInViewport({ ratio: 1 });
  await place(page).click(NAME);
};
/** It alone shows and hides the pages under it. */
const arrow = (page) => button(page, "Pages of Protection");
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
  await openPlace(page);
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
  // Or the press below meets the row of the one that goes.
  await expect(page.getByRole("navigation")).toHaveCount(0);
  await page.keyboard.press("Control+Shift+S");
  await openPlace(page);
  await button(page, "View all usage").click();
  await expect(page.getByRole("region", { name: "Usage", exact: true })).toBeVisible();
  await button(page, "Models").click();
  await expect(page.getByText("Kimi K3.1 Pro")).toBeVisible();
});

test("another page of the app ends the reading of a reply", async ({ page }) => {
  await page.addInitScript(fakeVoices, [LOCAL]);
  await open(page, { scene: "chat" });
  await button(page, "Why the orders query is slow").first().click({ force: true });
  await button(page, "Read aloud").last().click();
  await expect(button(page, "Stop reading")).toBeVisible();
  await openPlace(page);
  await expect.poll(() => page.evaluate(() => window.said.at(-1))).toBe("stopped");
  await button(page, "Why the orders query is slow").first().click({ force: true });
  await expect(button(page, "Read aloud").last()).toBeVisible();
  await expect(button(page, "Stop reading")).toHaveCount(0);
});

test("the row of Protection opens its page with those under it, and only its arrow puts them away", async ({ page }) => {
  await open(page);
  const under = (name) => page.getByRole("button", { name, exact: true });
  await expect(arrow(page)).toHaveAttribute("aria-expanded", "false");
  await expect(under("Agents")).toHaveCount(0);
  // The arrow leaves the chat where it is. By keyboard it comes after the name.
  await place(page).focus();
  await page.keyboard.press("Tab");
  await expect(arrow(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(arrow(page)).toHaveAttribute("aria-expanded", "true");
  await expect(under("Models")).toBeVisible();
  await expect(box(page)).toBeVisible();
  await page.keyboard.press("Space");
  await expect(under("Models")).toHaveCount(0);
  await place(page).press("Enter");
  await expect(arrow(page)).toHaveAttribute("aria-expanded", "true");
  await button(page, "View all agents").click();
  await expect(under("Agents")).toHaveAttribute("aria-current", "page");
  await expect(place(page)).not.toHaveAttribute("aria-current", "page");
  // From a page under it the row leads to its own.
  await place(page).press("Enter");
  await expect(place(page)).toHaveAttribute("aria-current", "page");
  // The last choice stays on the device.
  await under("Usage").click();
  await expect(under("Usage")).toHaveAttribute("aria-current", "page");
  await button(page, "New chat").first().click();
  await reload(page);
  await expect(under("Usage")).toBeVisible();
  // The rest of the row takes the press, also beside the switch, and a second one changes nothing.
  const { x, y, height } = await beside(page).boundingBox();
  for (let press = 0; press < 2; press++) {
    await page.mouse.click(x - 12, y + height / 2);
    await expect(place(page)).toHaveAttribute("aria-current", "page");
    await expect(under("Models")).toBeVisible();
  }
  await expect(beside(page)).toBeChecked();
  // Without them the row stands for the page that is open.
  await under("Models").click();
  await arrow(page).click();
  await expect(under("Models")).toHaveCount(0);
  await expect(page.getByText("Kimi K3.1 Pro")).toBeVisible();
  await expect(place(page)).toHaveAttribute("aria-current", "page");
  await button(page, "New chat").first().click();
  await reload(page);
  await expect(box(page)).toBeVisible();
  await expect(arrow(page)).toHaveAttribute("aria-expanded", "false");
});

test.describe("by touch", () => {
  test.use({ hasTouch: true, isMobile: true });
  test("the arrow of Protection has room for a finger beside the name and the switch", async ({ page }) => {
    await open(page);
    const [fold, toggle] = await Promise.all([arrow(page).boundingBox(), beside(page).boundingBox()]);
    expect(Math.min(fold.width, fold.height, toggle.width, toggle.height)).toBeGreaterThanOrEqual(44);
    expect(fold.x + fold.width).toBeLessThanOrEqual(toggle.x);
    const name = await page.getByRole("navigation").getByText("Protection", { exact: true }).boundingBox();
    expect(name.x + name.width).toBeLessThanOrEqual(fold.x);
    await page.touchscreen.tap(fold.x + fold.width - 2, fold.y + fold.height / 2);
    await expect(button(page, "Models")).toBeVisible();
    await expect(box(page)).toBeVisible();
  });
});

test("a model's row is one press area with one highlight, up to its edges", async ({ page }) => {
  await open(page, { theme: "dark" });
  await openPlace(page);
  await button(page, "Models").click();
  const row = page.getByRole("table").getByRole("row").filter({ hasText: "GLM 5.3" });
  await expect(row.getByRole("button")).toHaveCount(2); // The details and the copy, neither inside another.
  const { x, y, width, height } = await row.boundingBox();
  const colours = () => row.locator("*").evaluateAll((all) => all.map((one) => getComputedStyle(one).backgroundColor));
  const widths = await row.locator("*").evaluateAll((all) => all.map((one) => one.getBoundingClientRect().width));
  await page.mouse.move(0, 0);
  const plain = await colours();
  for (const [across, down] of [[2, 3], [width / 2, height / 2], [width - 3, height - 3], [60, 18]]) {
    await page.mouse.move(x + across, y + down);
    await expect.poll(async () => (await colours()).flatMap((colour, index) => colour === plain[index] ? [] : [widths[index]])).toEqual([width]);
    await page.waitForTimeout(300);
    const hovered = await colours();
    await page.mouse.down();
    await expect.poll(async () => (await colours()).flatMap((colour, index) => colour === hovered[index] ? [] : [widths[index]])).toEqual([width]);
    await page.mouse.up();
    await expect(page.getByRole("dialog", { name: "GLM 5.3" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.mouse.move(0, 0);
  }
  // A press on the button in it is not one on the row.
  const copy = await row.getByRole("button", { name: /^Copy/ }).boundingBox();
  await page.mouse.move(copy.x + copy.width / 2, copy.y + copy.height / 2);
  const ground = async () => (await colours())[widths.findIndex((one, index) => one === width && lit[index] !== plain[index])];
  await expect.poll(async () => (await colours()).filter((colour, index) => colour !== plain[index]).length).toBe(2);
  await page.waitForTimeout(300);
  const lit = await colours();
  const before = await ground();
  await page.mouse.down();
  await page.waitForTimeout(300);
  expect(await ground()).toBe(before);
  await page.mouse.up();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("the pages of the usage count what the summary counts", async ({ page }) => {
  await open(page);
  await openPlace(page);
  await button(page, "Usage").click();
  const foot = page.getByRole("status").filter({ hasText: /^\d+–\d+ of \d+$/ });
  const receipts = page.getByRole("button", { name: /View receipt/ });
  await expect(foot).toHaveText(/^1–20 of /);
  const total = (await foot.textContent()).split(" of ")[1];
  await expect(page.getByText(`${total} records`)).toBeVisible();
  await expect(receipts).toHaveCount(20);
  await expect(button(page, "Previous usage page")).toBeDisabled();
  await button(page, "Next usage page").click();
  await expect(foot).toHaveText(`21–40 of ${total}`);
  await expect(receipts).toHaveCount(20);
});

test("the switch in the sidebar turns Protection off and on, and leaves the page and the menu as they are", async ({ page }) => {
  await open(page);
  await expect(beside(page)).toBeChecked();
  await beside(page).press("Space");
  await expect(beside(page)).not.toBeChecked();
  await expect(beside(page)).toBeFocused();
  await expect(place(page)).toHaveAccessibleName("Protection: Not protected");
  await expect(box(page)).toBeVisible();
  await expect(arrow(page)).toHaveAttribute("aria-expanded", "false");
  await openPlace(page);
  await expect(main(page)).not.toBeChecked();
  await beside(page).click();
  await expect(main(page)).toBeChecked();
});

test("a press on the switch of the sidebar while it is off duty does nothing", async ({ page }) => {
  await open(page, { scene: "stopped" });
  await expect(beside(page)).toBeDisabled();
  const { x, y, width, height } = await beside(page).boundingBox();
  await page.mouse.click(x + width / 2, y + height / 2);
  await expect(box(page)).toBeVisible();
  await expect(arrow(page)).toHaveAttribute("aria-expanded", "false");
});

// Every state of protection: whether the switch is green, whether it is on, the words under the name, and the mark.
const STATES = {
  protected: [true, true, "", false],
  notProtected: [false, false, "", false],
  profileRequired: [false, undefined, "", false],
  starting: [false, false, "Starting…", false],
  reconnecting: [false, true, "Reconnecting…", false],
  verifyingConfiguration: [false, false, "Verifying configuration…", false],
  verifying: [false, true, "Verifying…", false],
  configurationVerified: [false, false, "Configuration verified", false],
  appUpdated: [false, true, "Restart required", true],
  localApiUnavailable: [false, true, "Local API unavailable", true],
  verificationFailed: [false, true, "Verification failed", true],
  interrupted: [false, false, "Protection interrupted", true],
  apiKeyRequired: [false, true, "API key needed", true],
  // From a service newer than the app.
  somethingNew: [false, true, "Something new", true],
};

test("the states of protection below are all there are", () => {
  const [, names] = /type ProtectionPhase = (.*);/.exec(readFileSync(resolve(import.meta.dirname, "../../src/shared/contracts.generated.ts"), "utf8"));
  expect(Object.keys(STATES).sort()).toEqual([...names.matchAll(/"(\w+)"/g)].map(([, name]) => name).concat("somethingNew").sort());
});

for (const [phase, [green, on, words, mark]] of Object.entries(STATES)) {
  test(`the sidebar shows protection as it is: ${phase}`, async ({ page }) => {
    await open(page, { phase });
    const sidebar = page.getByRole("navigation");
    const isGreen = (found) => found.evaluate((element) => [element, ...element.querySelectorAll("*")].some((part) => {
      const [red, green, blue] = getComputedStyle(part).backgroundColor.match(/[\d.]+/g).map(Number);
      return green > red + 20 && green > blue + 20;
    }));
    const look = async (found) => {
      if (on === undefined) return expect(found).toHaveCount(0);
      await expect(found).toBeChecked({ checked: on });
      expect(await isGreen(found)).toBe(green);
    };
    await look(beside(page));
    if (words) await expect(sidebar.getByText(words, { exact: true })).toBeVisible();
    else await expect(sidebar.getByText("Not protected", { exact: true })).toHaveCount(0);
    await expect(place(page)).toHaveAccessibleName(`Protection: ${words || (phase === "protected" ? "Protected" : "Not protected")}`);
    await expect(sidebar.getByRole("img", { name: words || "Needs attention", exact: true })).toHaveCount(mark ? 1 : 0);
    // Its page looks the same.
    await openPlace(page);
    await expect(box(page)).toHaveCount(0);
    // Until it is restarted, the app has nothing to turn on or off.
    if (phase === "appUpdated") await expect(main(page)).toHaveCount(0);
    else await look(main(page));
    if (words) await expect(sidebar.getByText(words, { exact: true })).toBeVisible();
  });
}

// What is wrong is said under the state, with the way out.
for (const [phase, reason, way] of [
  ["interrupted", "Cannot reach rapid.api.redpill.ai. Check the endpoint URL and your network connection.", "Retry"],
  ["localApiUnavailable", "Cannot listen on 127.0.0.1:4180: Address already in use", "Local API settings"],
  ["appUpdated", "The app was updated.", "Restart App"],
]) {
  test(`its page says why, and what helps: ${phase}`, async ({ page }) => {
    await open(page, { phase });
    await openPlace(page);
    const card = page.getByRole("region", { name: "Protection status" });
    await expect(card).toContainText(reason);
    await card.getByRole("button", { name: way, exact: true }).click();
    if (phase === "interrupted") await expect(place(page)).toHaveAccessibleName("Protection: Protected");
    if (phase === "localApiUnavailable") await expect(page.getByRole("dialog")).toBeVisible();
  });
}

test("no agent is called connected while protection does not work", async ({ page }) => {
  for (const phase of ["protected", "verifying", "reconnecting", "interrupted", "verificationFailed", "localApiUnavailable", "apiKeyRequired"]) {
    await open(page, { phase });
    await openPlace(page);
    const works = phase === "protected";
    await expect(page.getByRole("switch", { name: /Claude Code/ })).toBeChecked();
    await expect(page.getByText("Connected", { exact: true })).toHaveCount(works ? 2 : 0);
    await expect(page.getByText("Inactive", { exact: true })).toHaveCount(works ? 0 : 2);
    await button(page, "View all agents").click();
    await expect(page.getByText(works ? "2 connected" : "0 connected")).toBeVisible();
  }
});

test("the calendar of the usage stays beside the sidebar, and marks a day once", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-12-31T12:00:00"));
  for (const [width, months] of [[800, 1], [1052, 2], [1440, 2]]) {
    await open(page, { width });
    await openPlace(page);
    await button(page, "Usage").click();
    await page.getByRole("button", { name: /^Date range/ }).click();
    const apply = button(page, "Apply");
    await expect(apply).toBeVisible();
    const sidebar = await page.getByRole("navigation").boundingBox();
    const zone = await page.getByText(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone), { exact: true }).boundingBox();
    const end = await apply.boundingBox();
    expect(zone.x).toBeGreaterThan(sidebar.x + sidebar.width);
    expect(end.x + end.width).toBeLessThan(width - 16);
    expect(end.x + end.width - zone.x > 400).toBe(months === 2);
    // The sheet of January has the end of December as well, without the mark.
    for (const day of ["2026-12-30", "2026-12-31"]) {
      await expect(button(page, day)).toHaveCount(months);
      expect(await button(page, day).evaluateAll((all) => all.filter((one) => getComputedStyle(one).backgroundColor !== "rgba(0, 0, 0, 0)").length)).toBe(1);
    }
  }
});

test("an open form stays when a new chat is asked for, which comes when it closes", async ({ page }) => {
  await open(page);
  await openPlace(page);
  await button(page, "Local API settings").click();
  const form = page.getByRole("dialog");
  await expect(form).toBeVisible();
  await page.keyboard.press("Control+Shift+O");
  await expect(form).toBeVisible();
  await expect(box(page)).toHaveCount(0);
  await form.getByRole("button", { name: "Close" }).first().click();
  await expect(box(page)).toBeVisible();
});

test("a wish for a reply and a changed queued message survive a look at Protection", async ({ page }) => {
  await open(page);
  const chat = page.getByRole("navigation").getByRole("button", { name: "Flat sourdough", exact: true });
  const away = async () => {
    await openPlace(page);
    await expect(main(page)).toBeVisible();
    await chat.click({ force: true });
  };
  await chat.click({ force: true });
  await page.getByRole("button", { name: "Regenerate" }).last().click();
  await page.getByRole("menuitem", { name: "Say what to change…" }).click();
  await box(page).fill("Shorter");
  await away();
  await expect(page.getByText("Say what the new answer should do differently.", { exact: false })).toBeVisible();
  await expect(box(page)).toHaveValue("Shorter");
  // Another chat has nothing of it.
  await page.getByRole("navigation").getByRole("button", { name: "The quadratic formula", exact: true }).click({ force: true });
  await expect(box(page)).toHaveValue("");
  await chat.click({ force: true });
  await expect(box(page)).toHaveValue("");
  // While a reply is written, a message waits.
  await box(page).fill("Write a long story");
  await page.keyboard.press("Enter");
  await expect(button(page, "Stop the reply")).toBeVisible();
  await box(page).fill("And then?");
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Options for And then?", exact: true }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  await box(page).fill("And then what?");
  await away();
  await expect(box(page)).toHaveValue("And then what?");
});

test("a message turns the home into a chat, and New chat brings the home back", async ({ page }) => {
  await open(page);
  // Until then a message waits as a draft.
  await expect(page.getByRole("button", { name: /^Encrypted/ })).toBeVisible();
  await box(page).fill("Hello");
  await page.keyboard.press("Enter");
  await expect(button(page, "Copy reply")).toBeVisible({ timeout: 20_000 });
  await openPlace(page);
  await expect(main(page)).toBeVisible();
  await button(page, "New chat").first().click();
  await expect(button(page, "Copy reply")).toHaveCount(0);
  await expect(box(page)).toBeFocused();
});

test("the account menu says what is left, on the way to the plan in the settings", async ({ page }) => {
  for (const [app, settings] of [["home", page.getByRole("region", { name: "Settings" })], ["chat", page.getByRole("dialog", { name: "Settings" })]]) {
    await open(page, { app });
    await page.getByRole("button", { name: /^Account: / }).click();
    await page.getByRole("menuitem", { name: "Plan and usage, 62% left" }).click();
    await expect(page.getByRole("tab", { name: "Plan and usage" })).toHaveAttribute("aria-selected", "true");
    await expect(settings.getByText("38% used", { exact: true })).toBeVisible();
  }
});

test("a draft survives a look at Protection", async ({ page }) => {
  await open(page);
  await box(page).fill("Half a thought");
  await openPlace(page);
  await expect(main(page)).toBeVisible();
  await button(page, "New chat").first().click();
  await expect(box(page)).toHaveValue("Half a thought");
});

test("the app opens with the page that was open last", async ({ page }) => {
  await open(page);
  await openPlace(page);
  await expect(main(page)).toBeVisible();
  await reload(page);
  await expect(main(page)).toBeVisible();
  await button(page, "New chat").first().click();
  await reload(page);
  await expect(box(page)).toBeFocused();
  await expect(main(page)).toHaveCount(0);
});

test("what is wrong shows beside a new chat, also without the sidebar, and its page has the way out", async ({ page }) => {
  for (const [scene, words] of [["fault", "Verification failed"], ["tool", "Needs attention"], ["stopped", "Background service stopped"]]) {
    await open(page, { scene });
    await expect(place(page), scene).toHaveAccessibleName(`Protection: ${words}`);
  }
  // The sidebar goes and comes back. Each has to be over, or a press begins on the row of the one that goes.
  await page.keyboard.press("Control+Shift+S");
  await expect(page.getByRole("navigation")).toHaveCount(0);
  await button(page, "Show or hide the sidebar, Protection needs your attention").click();
  await expect(button(page, "Show or hide the sidebar")).toBeFocused();
  await openPlace(page);
  await page.getByRole("button", { name: /Start.*Service/ }).click();
  await expect(place(page)).toHaveAccessibleName("Protection: Protected");
  await expect(main(page)).toBeChecked();
});

test("a failed check is said with its reason, and Protection can be turned off", async ({ page }) => {
  await open(page, { scene: "fault" });
  await openPlace(page);
  await expect(page.getByRole("region", { name: "Protection status" })).toContainText("Check did not pass");
  await main(page).click();
  await expect(main(page)).not.toBeChecked();
});

test("who never set the proxy up sees no offer in a new chat, and the first steps on its page", async ({ page }) => {
  await open(page, { scene: "chat" });
  await expect(page.getByText("Add a profile")).toHaveCount(0);
  await openPlace(page);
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
  await page.getByRole("tab", { name: "Chat", exact: true }).click();
  await expect(page.getByText("Sign in to Chat to change its settings.")).toBeVisible();
  await page.getByRole("tab", { name: "Connections" }).click();
  await expect(button(page, "Profiles")).toBeVisible();
  // Chat is one press away, and stays the choice.
  await button(page, "New chat").click();
  await expect(page.getByRole("button", { name: /RedPill/ })).toBeVisible();
  await reload(page);
  await expect(page.getByRole("button", { name: /RedPill/ })).toBeVisible();
  await openPlace(page);
  await expect(main(page)).toBeChecked();
});

test("the settings are one page in parts, open with the last one, and lists open over it", async ({ page }) => {
  await open(page);
  const openSettings = async () => {
    await page.getByRole("button", { name: /^Account: / }).click();
    await page.getByRole("menuitem", { name: "Settings" }).click();
  };
  const part = (name) => page.getByRole("tab", { name, exact: true });
  await openSettings();
  await expect(part("General")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab")).toHaveText(["General", "Account", "Plan and usage", "Chat", "Memory", "Privacy and security", "Connections", "Advanced"]);
  // Beside Chat, what a preview shows may be the user's own.
  const sample = page.getByRole("region", { name: "Settings" }).getByText("Sample data");
  await expect(sample).toBeVisible();
  await part("Chat").click();
  await expect(sample).toHaveCount(0);
  await page.getByRole("textbox", { name: "Custom instructions" }).fill("Be brief.");
  await button(page, "Import chats").click();
  await expect(page.getByRole("dialog", { name: "Import chats" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Custom instructions" })).toHaveValue("Be brief.");
  // Kept when the field is left, though the page stays.
  await button(page, "New chat").click();
  await openSettings();
  await expect(part("Chat")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("textbox", { name: "Custom instructions" })).toHaveValue("Be brief.");
});

test("a fresh install starts with the sign-in page, and Protection works without it", async ({ page }) => {
  await open(page, { scene: "first" });
  await expect(page.getByRole("button", { name: /RedPill/ })).toBeVisible();
  await expect(main(page)).toBeHidden();
  await openPlace(page);
  await expect(page.getByRole("button", { name: /Add Profile/ }).first()).toBeEnabled();
});

test("signing out of Chat leaves the sidebar and Protection", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: /Alex Chen/ }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await page.getByRole("dialog", { name: "Sign out?" }).getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: /RedPill/ })).toBeVisible();
  await openPlace(page);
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
  await menu.getByRole("button", { name: "Why the orders query is slow", exact: true }).click({ force: true });
  await expect(menu).toBeHidden();
  await expect(page.getByRole("button", { name: "Copy reply" }).first()).toBeVisible();
});

test("on a phone a place closes the menu above the chats, also the one that is open", async ({ page }) => {
  await open(page, { width: 390 });
  const menu = page.getByRole("dialog", { name: "Chats" });
  for (const press of [() => place(menu).click(NAME), () => button(menu, "Models").click()]) {
    for (let time = 0; time < 2; time++) {
      await button(page, "Open sidebar").click();
      await press();
      await expect(menu).toBeHidden();
    }
  }
});

test("on a phone a page shows without the menu above it before Chat is open", async ({ page }) => {
  await open(page, { scene: "first", width: 390 });
  await page.goto("https://home.test/?scene=first&theme=light&lang=en&page=models");
  await expect(page.getByRole("region", { name: "Models" })).toBeVisible();
  expect((await page.getByRole("region", { name: "Models" }).boundingBox()).y).toBe(0);
  await expect(page.getByRole("navigation")).toHaveCount(0);
  await button(page, "Open sidebar").click();
  await page.getByRole("navigation").getByRole("button", { name: "Models", exact: true }).click();
  await expect(page.getByRole("navigation")).toHaveCount(0);
  // The first press opens Protection, the second finds it open.
  for (let press = 0; press < 2; press++) {
    await button(page, "Open sidebar").click();
    await openPlace(page);
    await expect(page.getByRole("navigation")).toHaveCount(0);
  }
  await button(page, "Open sidebar").click();
  await page.getByRole("navigation").getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();
  await expect(page.getByRole("navigation")).toHaveCount(0);
});

test("the key of the settings is among the shortcuts and opens them, also from the message", async ({ page }) => {
  await open(page);
  await expect(box(page)).toBeFocused();
  await page.keyboard.press("Control+/");
  const keys = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(keys.getByText("Settings", { exact: true })).toBeVisible();
  await expect(keys.getByText("Ctrl+,", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(keys).toHaveCount(0);
  await expect(box(page)).toBeFocused();
  await page.keyboard.press("Control+,");
  await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();
});

test("the sidebar goes away by key and stays away", async ({ page }) => {
  await open(page);
  await expect(box(page)).toBeFocused();
  await page.keyboard.press("Control+Shift+S");
  await expect(search(page)).toBeHidden();
  await reload(page);
  await expect(box(page)).toBeVisible();
  await expect(search(page)).toBeHidden();
});

test("the keyboard passes the sidebar to a page of Protection", async ({ page }) => {
  await open(page);
  await place(page).click({ force: true });
  await button(page, "Agents").click();
  await button(page, "Skip to the page").press("Enter");
  await expect(page.getByRole("region", { name: "Agents" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("switch", { name: "Claude Code connection" })).toBeFocused();
});

test("a page of Protection opens without its states being read out", async ({ page }) => {
  await open(page);
  await place(page).click({ force: true });
  await button(page, "Agents").click();
  const agents = page.getByRole("region", { name: "Agents" });
  await expect(agents.getByText("Connected", { exact: true })).toHaveCount(2);
  await expect(agents.getByRole("status")).toHaveCount(0);
});

test("the button of the sidebar keeps the focus on its way to the page and back", async ({ page }) => {
  await open(page);
  const toggle = button(page, "Show or hide the sidebar");
  for (const list of ["toBeHidden", "toBeVisible"]) {
    await toggle.press("Enter");
    await expect(search(page))[list]();
    await expect(toggle).toBeFocused();
  }
});

for (const [app, widths] of [["home", [720, 1052, 1920]], ["chat", [360, 768, 1920]]]) {
  test(`${app} fits every width`, async ({ page }) => {
    for (const width of widths) {
      await open(page, { app, width });
      await expect(box(page)).toBeInViewport({ ratio: 1 });
      expect(await overflow(page), `${width}`).toBeLessThanOrEqual(0);
      if (app === "chat") continue;
      await openPlace(page);
      await expect(main(page)).toBeInViewport({ ratio: 1 });
      expect(await overflow(page), `Protection, ${width}`).toBeLessThanOrEqual(0);
      await button(page, "New chat").first().click(); // It would open with Protection again.
    }
  });
}

for (const theme of ["light", "dark"]) for (const scene of ["home", "off", "fault", "chat"]) {
  test(`the home and Protection meet WCAG 2.2 AA: ${scene}, ${theme}`, async ({ page }) => {
    const check = async (screen) => {
      const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).disableRules(["label-content-name-mismatch", "meta-viewport"]).analyze();
      expect.soft(violations.flatMap(({ id, help, nodes }) => nodes
        // `Radio` of NSH says that it is selected as well as checked.
        .filter(({ html }) => !(id === "aria-allowed-attr" && html.includes('role="radio"'))).map(({ html }) => `${help}: ${html.slice(0, 200)}`)), screen).toEqual([]);
    };
    await open(page, { scene, theme });
    await expect(box(page)).toBeVisible();
    if (scene === "home") await check("a new chat");
    await openPlace(page);
    await expect(box(page)).toHaveCount(0);
    await check(scene);
  });
}
