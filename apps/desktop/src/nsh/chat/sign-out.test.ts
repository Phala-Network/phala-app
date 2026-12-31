import { expect, open, test } from "nsh/test";

const LINKS = "Turn off 1 shared link";
const OTHERS = "Also sign out of 2 other accounts on this device";

test("signing out takes the links and the other accounts along only where that is ticked, and stays when the links cannot be turned off", async () => {
  const app = await open("./demo/SignOut.tsx", { platform: "windows", width: 900, height: 900 });
  await app.waitFor("text:Done: nothing");
  await app.press("role:button[Ask everything]");
  await app.waitFor("text:/^The chats there stay on this device, encrypted/");
  await app.press("role:button[Sign out]");
  await app.waitFor("text:Done: nothing, signed out");

  await app.press("role:button[Ask everything]");
  await app.press(`role:checkbox[${LINKS}]`);
  await app.press(`role:checkbox[${OTHERS}]`);
  await app.waitFor("text:/^The chats there are deleted from this device too/");
  await app.press("role:button[Sign out]");
  await app.waitFor("text:/^It could not be turned off/");
  expect(app.count("text:Done: nothing, signed out")).toBe(1);
  await app.press("role:button[Sign out]");
  await app.waitFor("text:Done: nothing, signed out, links off, signed out everywhere");

  await app.press("role:button[Ask everything]");
  await app.press("role:button[Save recovery code]");
  await app.waitFor("text:/everywhere, code$/");
  await app.press("role:button[Ask the least]");
  await app.waitFor("text:/^You need your recovery code or a passkey/");
  expect([LINKS, OTHERS].map((name) => app.count(`role:checkbox[${name}]`))).toEqual([0, 0]);
}, 60_000);
