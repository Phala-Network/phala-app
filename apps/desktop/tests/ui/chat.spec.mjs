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
  // `WebView` names the element around its frame, not the frame.
  ["frame-title", /^<iframe class="nsh-fill"/],
  // A wide block of code is no Tab stop. Browsers make it one themselves, except Safari.
  ["scrollable-region-focusable", /^<div class="nsh-v nsh-scroll nsh-ox"/],
];

const route = async (page) => {
  const root = resolve(import.meta.dirname, "../../.nsh/ui/chat");
  await page.route("https://chat.test/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    const path = resolve(root, pathname === "/" ? "index.html" : decodeURIComponent(pathname.slice(1)));
    if (!path.startsWith(root + sep)) return route.abort();
    await route.fulfill({ path });
  });
};

test.beforeEach(({ page }) => route(page));

async function open(page) {
  await page.goto("https://chat.test/");
  await expect(page.getByRole("button", { name: "Encrypted. About this conversation's encryption" })).toBeVisible();
  // The chats come from the storage a moment later.
  await expect(page.locator('.nsh-empty[aria-label="Chats"]')).toHaveCount(0);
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

for (const [width, height, place] of [[1280, 800, "region"], [360, 760, "dialog"]]) {
  test(`what a reply made opens with its source and versions, at a width of ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await open(page);
    if (width < 768) await page.getByRole("button", { name: "Chats", exact: true }).click();
    await page.getByRole("button", { name: "Tip calculator", exact: true }).click();
    await page.getByRole("button", { name: "Open A stamp" }).press("Enter");
    const drawing = page.getByRole(place, { name: "Preview: A stamp" });
    await expect(drawing.frameLocator("iframe").getByRole("img", { name: "A stamp" })).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(drawing).toBeHidden();

    await page.mouse.move(width / 2, height / 2);
    await page.mouse.wheel(0, -5000);
    await expect(page.getByText("Make a small web page that works out a tip")).toBeInViewport();
    // The list uses its elements again, so their order is not that of the messages.
    const cards = page.getByRole("button", { name: "Open Tip calculator" });
    const tops = await cards.evaluateAll((all) => all.map((card) => card.getBoundingClientRect().top));
    await cards.nth(tops.indexOf(Math.min(...tops))).click();
    const preview = page.getByRole(place, { name: "Preview: Tip calculator" });
    const shown = preview.frameLocator("iframe").frameLocator("iframe");
    await expect(shown.getByLabel("Bill")).toBeVisible();
    await expect(shown.getByLabel("People")).toHaveCount(0);
    // Its script would have put an amount here. Without the headers of the web server nothing offers to run it.
    await expect(shown.locator("output")).toHaveText("–");
    await expect(preview.getByText("They stay off here")).toBeVisible();
    await expect(preview.getByRole("button", { name: "Run scripts" })).toHaveCount(0);
    await expectAccessible(page, "a preview");
    await preview.getByRole("button", { name: "Later version" }).click();
    await expect(shown.getByLabel("People")).toBeVisible();
    await preview.getByRole("radio", { name: "Source" }).click();
    await expect(preview.getByText("<!doctype html>").first()).toBeVisible();
    await expectAccessible(page, "its source");
    await preview.getByRole("button", { name: "Save the file" }).click();
    await expect(page.getByText("Opened outside the app, this file can run its scripts")).toBeVisible();
    await preview.getByRole("button", { name: /^Close/ }).click();
    await expect(preview).toBeHidden();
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

/** Voices of a browser, in place of those of the machine. `window.said` lists what each one said; nothing ends by itself. */
const fakeVoices = (voices) => {
  window.said = [];
  let current;
  const synthesis = {
    getVoices: () => voices,
    speak(utterance) { current = utterance; window.said.push(`${utterance.voice?.name}: ${utterance.text}`); },
    cancel() { if (current) window.said.push("stopped"); current = undefined; },
  };
  window.endUtterance = () => { const ended = current; current = undefined; ended.onend({}); };
  window.setVoices = (next) => { voices = next; synthesis.onvoiceschanged(); };
  Object.defineProperty(window, "speechSynthesis", { value: synthesis });
  window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
};
const LOCAL = { name: "Samantha", lang: "en-US", localService: true, default: false };
const REMOTE = { name: "Online", lang: "en-US", localService: false, default: true };

test("a reply is read by a voice on the device, and never by a remote one", async ({ page }) => {
  await page.addInitScript(fakeVoices, [REMOTE]);
  await open(page);
  await page.getByRole("button", { name: "Show me the quadratic formula with an example" }).click();
  await expect(page.getByRole("button", { name: "Copy reply" })).toBeVisible({ timeout: 20_000 });
  const read = page.getByRole("button", { name: "Read aloud" });
  await expect(read).toHaveCount(0);

  await page.evaluate((voices) => window.setVoices(voices), [REMOTE, { ...LOCAL, name: "Albert" }, LOCAL]);
  await read.focus();
  await page.keyboard.press("Enter");
  const said = () => page.evaluate(() => window.said);
  await expect.poll(said).toEqual(["Samantha: The quadratic formula solves"]);
  const stop = page.getByRole("button", { name: "Stop reading" });
  await expect(stop).toBeFocused();
  await page.evaluate(() => window.endUtterance());
  await expect.poll(said).toEqual(["Samantha: The quadratic formula solves", "Samantha: A formula."]);

  // The voice is gone before the next words: they are not said by another.
  await page.evaluate((voices) => { window.setVoices(voices); window.endUtterance(); }, [REMOTE]);
  await expect(page.getByText("This reply could not be read aloud.", { exact: true })).toBeVisible();
  await expect(stop).toHaveCount(0);
  expect((await said()).filter((line) => !line.startsWith("Samantha"))).toEqual([]);

  await page.evaluate((voices) => window.setVoices(voices), [LOCAL]);
  // However the reply goes out of sight.
  for (const leave of [
    () => page.getByRole("button", { name: "New chat", exact: true }).first().click(),
    async () => {
      await page.getByRole("button", { name: "More" }).last().click();
      await page.getByRole("menuitem", { name: "Delete" }).click();
      await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
    },
    async () => {
      await page.getByRole("button", { name: "Demo" }).click();
      await page.getByText("Signed out", { exact: true }).click();
    },
  ]) {
    await page.getByRole("button", { name: "New chat", exact: true }).first().click();
    await page.getByRole("region", { name: "New chat" }).getByRole("button", { name: "Show me the quadratic formula with an example" }).click();
    await read.click({ timeout: 20_000 });
    await expect.poll(async () => (await said()).at(-1)).toBe("Samantha: The quadratic formula solves");
    await leave();
    await expect.poll(async () => (await said()).at(-1)).toBe("stopped");
  }
});

test("Chrome for Android calls every voice local, so there is no reading", async ({ browser }) => {
  const context = await browser.newContext({ userAgent: "Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36" });
  const page = await context.newPage();
  await route(page);
  await page.addInitScript(fakeVoices, [LOCAL]);
  await open(page);
  await page.getByRole("button", { name: "Show me the quadratic formula with an example" }).click();
  await expect(page.getByRole("button", { name: "Copy reply" })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("button", { name: "Read aloud" })).toHaveCount(0);
  await context.close();
});
