// The folder in the line under the message box, in the reply and in the settings. A package without folders shows none of it.
import { expect, open, test } from "nsh/test";
import { folderEngine } from "./folder-read";
import { usesComputer } from "./computer";

const start = async () => {
  const app = await open("../demo/Folders.tsx", { platform: "windows", width: 1280, height: 800 });
  await app.waitFor("label:/^Encrypted\\. About this conversation/", { timeout: 20_000 });
  return app;
};
type App = Awaited<ReturnType<typeof start>>;
const place = async (app: App, words: string) => void await app.waitFor(`label:/^Where this chat works: ${words}/`);
const openPlace = (app: App) => app.press("label:/^Where this chat works: /");
const none = usesComputer ? "Cloud computer" : "None";

if (!folderEngine) test("an app without folders offers none", async () => {
  const app = await start();
  await openPlace(app);
  await app.waitFor("role:menuitemradio[No computer]");
  expect(app.count("text:Add folder")).toBe(0);
}, 60_000);
else {
  test("after the loss of the key one action starts afresh, and the cloud computer stays as it is", async () => {
    const app = await open("../demo/LostKey.tsx", { platform: "windows", width: 1280, height: 800 });
    await app.waitFor("label:/^Encrypted\\. About this conversation/", { timeout: 20_000 });
    await place(app, none);
    await openPlace(app);
    expect(app.count("text:Add folder")).toBe(0);
    await app.press("text:Remove folder permissions");
    await openPlace(app);
    await app.waitFor("text:Add folder");
  }, 60_000);

  test("a folder is allowed once, takes the place of the computer, and is taken off again", async () => {
    const app = await start();
    await place(app, none);
    const add = async (name: string) => {
      await openPlace(app);
      await app.press("text:Add folder");
      await app.waitFor(`text:Allow access to ${name}?`);
      expect(app.count("text:/^Files used in this chat leave this device/")).toBe(1);
    };
    await add("Workshop");
    await app.press("role:button[Cancel]");
    await place(app, none);
    await add("Workshop");
    await app.press("role:button[Allow]");
    await place(app, "Workshop$");
    await add("Reports");
    await app.press("role:button[Allow]");
    await place(app, "Workshop, Reports$");
    await openPlace(app);
    await app.press("role:menuitemcheckbox[Workshop]");
    await place(app, "Reports$");
    await openPlace(app);
    await app.press(`role:menuitemradio[/^${none}/]`);
    await place(app, none);
    await openPlace(app);
    await app.press("role:menuitemradio[None]");
    await place(app, "None$");
    // It is known now, and not asked about again. Nothing is said of what is not checked.
    await openPlace(app);
    await app.waitFor("text:Add folder");
    expect(app.count("text:/^It starts when a task|^Chat can only read/")).toBe(0);
    await app.press("role:menuitemcheckbox[Workshop]");
    await place(app, "Workshop$");
  }, 60_000);

  test("what was read is one line that opens to the steps, and the settings revoke a folder", async () => {
    const app = await start();
    await openPlace(app);
    await app.press("text:Add folder");
    await app.press("role:button[Allow]");
    await place(app, "Workshop$");
    await app.type("id:composer", "When is the workshop?");
    await app.press("role:button[Send]");
    const line = "label:Last step failed · Read 2 files · 1 search";
    await app.waitFor(line, { timeout: 30_000 });
    expect(app.count("label:Read agenda.md")).toBe(0);
    await app.press(line);
    await app.press("label:Read agenda.md");
    await app.waitFor("text:Thursday, 10 am — workshop");
    expect(app.count("label:Could not read old/plan.pdf")).toBe(1);
    expect(app.count("text:/^It could not be opened/")).toBe(1);
    await app.press("label:/^Account: /");
    await app.press("text:Settings");
    await app.press("role:tab[Privacy and security]");
    await app.press("label:Remove Workshop");
    await app.waitFor("text:No folders yet.");
    await app.keyboard.press("escape");
    await place(app, none);
  }, 60_000);
}
