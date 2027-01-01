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
  await app.waitFor("text:/^The links could not be turned off/");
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

test("the system's alert asks where there is nothing to tick, and the sheet where there is, or where the system has none", async () => {
  for (const platform of ["ios", "android", "macos", "windows"] as const) {
    const app = await open("./demo/SignOut.tsx", { platform, width: 900, height: 900 });
    await app.waitFor("text:Done: nothing");
    let answer = "Cancel";
    app.onDialog(() => answer);
    const system = platform !== "windows";
    for (const said of ["nothing", "nothing, signed out"]) {
      await app.press("role:button[Ask the least]");
      if (!system) {
        await app.waitFor("text:/^You need your recovery code or a passkey/");
        await app.press(`role:button[${answer}]`);
      }
      await app.waitFor(`text:Done: ${said}`);
      answer = "Sign out";
    }
    expect([platform, app.dialogs().map(({ title }) => title)]).toEqual([platform, system ? ["Sign out?", "Sign out?"] : []]);

    await app.press("role:button[Ask everything]");
    await app.waitFor(`role:checkbox[${OTHERS}]`);
    expect([platform, app.dialogs().length]).toEqual([platform, system ? 2 : 0]);
  }
}, 60_000);

test("the system's alert offers the recovery code where there is none yet, and then signs nobody out", async () => {
  const app = await open("./demo/SignOut.tsx", { platform: "ios", width: 900, height: 900 });
  app.onDialog(() => "Save recovery code");
  await app.press("role:button[Ask without a recovery code]");
  await app.waitFor("text:Done: nothing, code");
  expect(app.dialogs()[0]?.message).toContain("You have no recovery code. Only your passkey opens your chats again.");
}, 60_000);
