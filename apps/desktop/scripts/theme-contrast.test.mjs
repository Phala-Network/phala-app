// WCAG 2.2 for the colors of the theme, each on every ground it stands on: 4.5 for text, 3 for
// lines, switches and the ring of the keyboard. See-through colors are laid over their ground first.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const { cssVars } = JSON.parse(await readFile(new URL("../src/nsh/theme.json", import.meta.url), "utf8"));

const channels = (hex) => hex.slice(1).match(/../g).map((pair) => Number.parseInt(pair, 16));
/** `color` over `ground`, as the see-through part `alpha` of itself. */
const over = ([r, g, b, a = 255], ground, alpha = a / 255) => [r, g, b].map((value, at) => value * alpha + ground[at] * (1 - alpha));
const luminance = (color) => color.slice(0, 3).map((value) => value / 255).map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
  .reduce((sum, value, at) => sum + value * [0.2126, 0.7152, 0.0722][at], 0);
function contrast(one, other) {
  const [low, high] = [luminance(one), luminance(other)].sort((a, b) => a - b);
  return (high + 0.05) / (low + 0.05);
}

for (const mode of ["light", "dark"]) {
  const token = (name) => {
    const value = cssVars[mode][name] ?? cssVars.theme[name];
    const alias = /^var\(--(.+)\)$/.exec(value);
    return alias ? token(alias[1]) : channels(value);
  };
  const on = (ground, name, alpha) => over(token(name), ground, alpha);
  const sidebar = token("sidebar"), segment = token("segment");
  /** Where pages, lists and dialogs put things, and how rows look under the pointer, chosen and pressed. */
  const plain = Object.fromEntries(["background", "card", "muted", "field", "popover", "dialog", "sidebar"].map((name) => [name, token(name)]));
  const rows = {
    lit: token("accent"), pressed: token("accent-active"), "lit in a menu": token("popover-accent"),
    "place, open": on(sidebar, "sidebar-accent"), "place, lit": on(sidebar, "foreground", 0.04), "place, pressed": on(sidebar, "foreground", 0.1),
  };
  const least = (limit, color, grounds) => {
    const low = Object.entries(grounds).map(([name, ground]) => [name, Math.floor(contrast(typeof color === "string" ? token(color) : color, ground) * 100) / 100]).filter(([, found]) => found < limit);
    assert.deepEqual(low, [], `${color} needs ${limit}`);
  };

  test(`text has enough contrast in ${mode}`, () => {
    least(4.5, "foreground", { ...plain, ...rows, segment });
    least(4.5, "muted-foreground", { ...plain, ...rows, segment });
    least(4.5, "syntax-comment", { code: token("code") });
    for (const tone of ["success", "warning", "destructive"]) least(4.5, tone, { ...plain, lit: rows.lit, tint: on(token("background"), tone, 0.1) });
    for (const ground of ["brand", "brand-hover", "primary-active"]) least(4.5, "brand-foreground", { [ground]: token(ground) });
  });

  test(`lines, switches and the keyboard's ring have enough contrast in ${mode}`, () => {
    const { background, card, muted, field, popover, dialog } = plain;
    least(3, "input", { background, card, muted, field, popover, dialog });
    least(3, "switch-off", { background, card, muted, popover, dialog, thumb: token("thumb") });
    least(3, "signal", { background, card, muted, popover, dialog, thumb: token("thumb-on") });
    least(3, "ring", { ...plain, ...rows, segment, "segment, lit": on(segment, "foreground", 0.08), "segment, chosen": token("segment-on") });
  });
}
