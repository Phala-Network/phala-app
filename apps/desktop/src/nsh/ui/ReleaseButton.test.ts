import { expect, test } from "nsh/test";
import { afterRelease } from "./ReleaseButton";

test("a held key acts once, when it is let go, and not for a key that went down elsewhere", () => {
  const key = afterRelease();
  let acts = 0;
  const press = () => key.give(() => { acts++; });
  for (let i = 0; i < 5; i++) { key.down("Enter", i > 0); press(); }
  expect(acts).toBe(0);
  key.up("Enter");
  expect(acts).toBe(1);
  // The focus came to it under a key that was held on the one before.
  key.down("Enter", true);
  press();
  key.up("Enter");
  expect(acts).toBe(1);
  // A pointer.
  press();
  expect(acts).toBe(2);
});

test("a press ends without acting when the focus or the window is left, and only its own key completes it", () => {
  const key = afterRelease();
  let acts = 0;
  const press = () => key.give(() => { acts++; });
  key.down("Enter");
  press();
  key.up("Shift");
  key.up(" ");
  expect(acts).toBe(0);
  key.cancel();
  key.up("Enter");
  expect(acts).toBe(0);
  // Let go in another window, so no key-up came: the next click works.
  press();
  expect(acts).toBe(1);
});
