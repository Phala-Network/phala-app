import { Storage } from "nsh";
import { expect, test } from "nsh/test";
import { createChatNavigation } from "./ChatLayout";

test("the Plan shortcut keeps the six choices between the plan and the chat", () => {
  const navigation = createChatNavigation();
  navigation.showSettings(true, "plan");
  expect(navigation.stack.routes().slice(1)).toEqual(["settings", "plan"]);
  navigation.stack.pop();
  expect(navigation.stack.routes().slice(1)).toEqual(["settings"]);
  navigation.showSettings(false);
  expect(navigation.stack.routes()).toHaveLength(1);
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("the side list is out of view only once it has slid away, however late that begins, and not if it came back", async () => {
  await Storage.removeItem("chat.sidebarHidden");
  // A busy page: its next frame is late.
  const LATE = 120;
  const { requestAnimationFrame, cancelAnimationFrame } = globalThis;
  Object.assign(globalThis, { requestAnimationFrame: (draw: () => void) => setTimeout(draw, LATE), cancelAnimationFrame: clearTimeout });
  const navigation = createChatNavigation();
  await wait(20);
  let began = 0;
  navigation.toggleSidebar();
  for (let time = 0; time < 200 && !navigation.gone(); time++) {
    if (!began && navigation.beside()) began = performance.now();
    await wait(5);
  }
  expect([navigation.hidden(), navigation.beside(), navigation.gone()]).toEqual([true, true, true]);
  expect(performance.now() - began >= 150).toBe(true);
  // There and away and back before a frame has passed.
  navigation.toggleSidebar();
  navigation.toggleSidebar();
  navigation.toggleSidebar();
  await wait(400);
  expect([navigation.hidden(), navigation.beside(), navigation.gone()]).toEqual([false, false, false]);
  Object.assign(globalThis, { requestAnimationFrame, cancelAnimationFrame });
});
