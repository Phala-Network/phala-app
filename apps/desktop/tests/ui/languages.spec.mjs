// The main pages in a made-up language: every text with accents, in brackets and longer
// (src/nsh/home/demo/pseudo.ts). A text that stays plain is written into the code.
import { resolve, sep } from "node:path";
import { expect, test } from "@playwright/test";
import { AGENTS } from "../../src/shared/contracts.generated.ts";

/** What the sample data brings, and what has one name in every language. */
const NAMES = [
  "Phala", "Ctrl+K", "JavaScript · Python · cURL", "TEE", "GitHub", "Alex Chen", "AC", "Personal", "RedPill", "Pro", "· Pro", ...AGENTS.map(({ name }) => name),
  "Launch announcement", "Tip calculator", "Why the orders query is slow", "Action items from Monday's meeting", "The quadratic formula", "Flat sourdough", "Water cycle diagram", "Database for an online shop",
];
const plainTexts = (page) => page.evaluate((names) => {
  const texts = [];
  const walker = document.createTreeWalker(document.querySelector(".nsh-root"), NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const { data, parentElement: parent } = walker.currentNode;
    if (!parent.closest("style,script") && parent.checkVisibility()) texts.push(data);
  }
  for (const attribute of ["aria-label", "placeholder"]) {
    for (const element of document.querySelectorAll(`[${attribute}]`)) if (element.checkVisibility()) texts.push(element.getAttribute(attribute));
  }
  const cut = (text) => text.endsWith("…") && names.some((name) => name.startsWith(text.slice(0, -1)));
  const known = [
    /^(qwen|moonshotai|z-ai|deepseek|openai)\/|^(Qwen|Kimi|GLM|DeepSeek|GPT)|^sk-pap-|^https?:|^~|^phala-ai /, // Sample models, keys, addresses, files and commands.
    /^\w{3} \d+(, \d{4})?( · [\d,.$]+)?$|^\d+:\d\d [AP]M$/, // Dates and times, which Intl writes.
  ];
  return [...new Set(texts)].filter((text) => /[A-Za-z]{2}/.test(text) && !/[À-ɏ]/.test(text) && !names.includes(text) && !cut(text) && !known.some((form) => form.test(text)));
}, NAMES);
/** Controls that reach over the edge of the window. */
const outside = (page) => page.evaluate(() => [...document.querySelectorAll("button,[role=button],[role=switch],[role=tab],[role=combobox],input,textarea")]
  .filter((element) => element.checkVisibility()).filter((element) => { const { left, right, width } = element.getBoundingClientRect(); return width && (left < -1 || right > innerWidth + 1); })
  .map((element) => element.getAttribute("aria-label") ?? element.textContent));

for (const width of [1052, 390]) {
  test(`every text is translatable and longer ones fit at ${width}`, async ({ page }) => {
    const root = resolve(import.meta.dirname, "../../.nsh/ui/home");
    await page.route("https://home.test/**", async (route) => {
      const { pathname } = new URL(route.request().url());
      const path = resolve(root, pathname === "/" ? "index.html" : decodeURIComponent(pathname.slice(1)));
      if (!path.startsWith(root + sep)) return route.abort();
      await route.fulfill({ path });
    });
    await page.setViewportSize({ width, height: 844 });
    await page.goto("https://home.test/?theme=light&lang=en-XA");
    const button = (name) => page.getByRole("button", { name }).first();
    const looksRight = async (name) => {
      await test.step(name, async () => {
        await page.mouse.move(0, 0); // No tooltip under it.
        await expect.poll(() => plainTexts(page)).toEqual([]);
        expect(await outside(page)).toEqual([]);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
        if (process.env.PICTURES) await page.screenshot({ path: `${process.env.PICTURES}/${width}-${name}.png` });
      });
    };
    // On a phone the sidebar is a menu.
    const open = async (name) => { if (width < 720) await button(/^\[Öpéñ šíðéb/).click(); await button(name).click({ force: true }); }; // The row around a button may be what takes the click.
    await expect(button(/^\[Ñéŵ|^\[Öpéñ šíðéb/)).toBeVisible();
    await looksRight("home");
    await open(/^\[Pŕöţéçţíöñ: /);
    await expect(page.getByRole("region").getByRole("switch").first()).toBeVisible();
    await looksRight("protection");
    await open(/^\[Möðéļš/);
    await looksRight("models");
    await open(/^\[Åççöüñţ: /);
    await page.getByRole("menuitem", { name: /^\[Šéţţíñĝš/ }).click();
    await looksRight("settings");
    await open(/^\[Åççöüñţ: /);
    await page.getByRole("menuitem", { name: /^\[Ûšáĝé/ }).click();
    await looksRight("usage");
  });
}
