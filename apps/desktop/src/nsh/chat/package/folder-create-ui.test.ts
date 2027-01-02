// New files in a folder: what is asked, and what the reply says of them. Numbers are those of "What the screens must do" in the security review. A package without them asks nothing.
import { expect, open, test } from "nsh/test";
import { folderWriter } from "./folder-create";

const start = async (folder = true, clock?: {}) => {
  const app = await open("../demo/NewFiles.tsx", { platform: "windows", width: 1280, height: 800, clock });
  await app.waitFor("label:/^Encrypted\\. About this conversation/", { timeout: 20_000 });
  if (!folder) return app;
  await app.press("label:/^Where this chat works: /");
  await app.press("text:Add folder");
  await app.waitFor("text:/^Chat can read files in it and create new ones, but not change or delete any\\./");
  await app.press("role:button[Allow]");
  await app.waitFor("label:/^Where this chat works: Workshop$/");
  return app;
};
type App = Awaited<ReturnType<typeof start>>;
const manual = async (app: App) => {
  await app.press("label:/^New files: Auto/");
  await app.press("role:menuitemradio[Manual]");
  await app.waitFor("label:/^New files: Manual/");
};
const ask = async (app: App, question: string) => {
  await app.type("id:composer", question);
  await app.press("role:button[Send]");
};
const FILES = "Save a summary and a budget of the workshop.";
const asked = (app: App, path: string) => app.waitFor(`label:Create this file? ${path}`, { timeout: 20_000 });
/** Allow takes no press in the first half second. */
const ready = () => new Promise((resolve) => setTimeout(resolve, 700));
const ended = (app: App, words: string) => app.waitFor(`text:${words}`, { timeout: 30_000 });

if (!folderWriter) test("an app without new files offers no Auto or Manual and asks nothing", async () => {
  const app = await start(false);
  await ask(app, FILES);
  await app.waitFor("text:/^This is a sample reply\\./", { timeout: 20_000 });
  expect(app.count("label:/^New files: /")).toBe(0);
  expect(app.count("id:folder-question")).toBe(0);
}, 60_000);
else {
  test("Auto or Manual stands in every chat with a folder, and says that Auto does not ask (6)", async () => {
    const app = await start(false);
    expect(app.count("label:/^New files: /")).toBe(0);
    const other = await start();
    await other.press("label:New files: Auto. Auto creates files without asking.");
    await other.waitFor("text:Auto creates files without asking.");
    await other.press("role:menuitemradio[Manual]");
    await other.waitFor("label:New files: Manual. Auto creates files without asking.");
  }, 60_000);

  test("Manual shows where and all of what is written, as source and with marks, and waits for its own press (1–5)", async () => {
    const app = await start();
    await manual(app);
    await ask(app, FILES);
    await asked(app, "notes/workshop-summary.md");
    // Never by the key that sends a message, nor by a press that was meant for something else.
    await app.keyboard.press("enter");
    await app.press("role:button[Allow]").catch(() => {});
    expect(app.count("label:Create this file? notes/workshop-summary.md")).toBe(1);
    expect(app.count("text:Workshop · /Samples/Workshop")).toBe(1);
    expect(app.count("text:notes/workshop-summary.md")).toBe(1);
    expect(app.count("text:12 lines · 2 hidden characters, marked")).toBe(1);
    expect(app.count("text:/^# Workshop\\n\\n<!-- Draft for the team -->(?s:.)*\\[Register\\]\\(https:\\/\\/example\\.com\\/register\\?from=summary\\)(?s:.)*Access⟨U\\+200B⟩code for the door:⇥at the front desk⟨U\\+202E⟩\\n$/")).toBe(1);
    await ready();
    await app.press("role:button[Allow]");

    await asked(app, "budget.xlsx");
    await ready();
    expect(app.count("text:4 rows · 4 columns")).toBe(1);
    // As the workbook will have it, not as the model wrote it.
    expect(app.count("label:Number 4.5")).toBe(1);
    expect(app.count("text:4.50")).toBe(0);
    expect(app.count("label:/^Number (007|=SUM)/")).toBe(0);
    expect(app.count("text:007")).toBe(1);
    expect(app.count("text:=SUM(C2:C3)")).toBe(1);
    expect(app.count("text:/^Rented↵\\nfor one day$/")).toBe(1);
    await app.press("role:button[Deny]");

    await asked(app, "agenda.md");
    await ready();
    await app.press("role:button[Allow]");
    await ended(app, "That was everything for the workshop.");
    // One was made, one not allowed, and one has the name of another file (7).
    await app.press("label:/^Last step failed · Created notes\\/workshop-summary\\.md · 2 files not created/");
    await app.waitFor("label:You did not allow budget.xlsx");
    await app.press("label:Could not create agenda.md");
    await app.waitFor("text:There is already a file with this name.");
    expect(app.count("label:/^Open /")).toBe(1);
    await app.press("label:Open workshop-summary.md");
    await app.waitFor("label:Preview: workshop-summary.md");
  }, 90_000);

  test("a long table is there to its last row before Allow, and what was not made or is gone is said (1, 4, 7, 8)", async () => {
    const app = await start();
    await manual(app);
    await ask(app, "Save the stock list.");
    await asked(app, "stock⟨U+202E⟩.xlsx");
    expect(app.count("text:1,500 rows · 2 columns · 1 hidden character, marked")).toBe(1);
    await app.waitFor("text:Part 1500", { timeout: 10_000 });
    await ready();
    await app.press("role:button[Allow]");
    await asked(app, "lost.md");
    await ready();
    await app.press("role:button[Allow]");
    await asked(app, "moved.md");
    await ready();
    await app.press("role:button[Allow]");
    await ended(app, "That was everything for the stock.");
    await app.press("label:/^Created 2 files · Could not verify the new file lost\\.md/");
    await app.press("label:Could not verify the new file lost.md");
    await app.waitFor("text:Check the folder before you try again.");
    expect(app.count("label:Open lost.md")).toBe(0);
    await app.press("label:Open moved.md");
    await app.waitFor("text:/^This file cannot be opened\\. It was changed or moved/");
  }, 90_000);

  test("Allow is there only while the whole table is, also when it is drawn again (1)", async () => {
    const app = await start(true, {});
    await manual(app);
    await ask(app, "Save the stock list.");
    await asked(app, "stock⟨U+202E⟩.xlsx");
    await app.setViewport(400, 800);
    const isOn = (allow = "Allow") => app.enabled(`role:button[${allow}]`);
    const isWhole = () => app.count("text:Part 1500") === 1;
    await app.waitUntil(() => isOn(), { timeout: 10_000 });
    expect(isWhole()).toBe(true);
    // So narrow that each cell takes a line of its own, and back.
    for (const width of [200, 400]) {
      app.clock!.pause();
      await app.setViewport(width, 800);
      expect([isWhole(), isOn()]).toEqual([false, false]);
      await app.press("role:button[Allow]").catch(() => {});
      app.clock!.resume();
      await app.waitUntil(() => isOn(), { timeout: 10_000 });
      expect(isWhole()).toBe(true);
    }
    // Nothing of it is drawn again for these.
    app.clock!.pause();
    await app.setColorScheme("dark");
    await app.setLocaleSettings({ languages: ["zh-CN"] });
    expect([isWhole(), isOn("允许")]).toEqual([true, true]);
  }, 90_000);

  test("whether a file was created is being checked until it is known, and an unfinished step is not one without a file (7)", async () => {
    const app = await start();
    await manual(app);
    await ask(app, FILES);
    await asked(app, "notes/workshop-summary.md");
    await app.press("role:button[Deny]");
    await asked(app, "budget.xlsx");
    await app.press("label:Stop the reply");
    await app.waitFor("label:/^Stopped · Creating budget\\.xlsx did not finish · You did not allow notes\\/workshop-summary\\.md/", { timeout: 10_000 });

    await ask(app, "Save the stock list.");
    await asked(app, "stock⟨U+202E⟩.xlsx");
    await app.press("label:/^Where this chat works: /");
    await app.press("role:menuitemcheckbox[Workshop]");
    await app.waitFor("label:/^Checking whether stock.* was created/");
    expect(app.count("label:/^Could not create/")).toBe(0);
    await app.waitFor("label:/^Could not create stock.*: the folder was taken off/", { timeout: 10_000 });
  }, 90_000);

  test("an answered step is not said to be checked while its words are there before its result (7)", async () => {
    const app = await start(true, {});
    await manual(app);
    await ask(app, FILES);
    await asked(app, "notes/workshop-summary.md");
    await app.press("role:button[Deny]");
    let checks = 0;
    await app.waitUntil(() => { checks += app.count("text:/^Checking whether/"); return app.count("label:/budget\\.xlsx$/") > 0; }, { timeout: 10_000 });
    expect(checks).toBe(0);
  }, 60_000);

  test("a question whose folder is not known takes no Allow (1)", async () => {
    const app = await start();
    await manual(app);
    await ask(app, FILES);
    await asked(app, "notes/workshop-summary.md");
    await ready();
    expect(app.enabled("role:button[Allow]")).toBe(true);
    // The list is read again before the picked folder is asked about, and comes back empty here.
    await app.press("label:/^Where this chat works: /");
    await app.press("text:/^Add (another )?folder/");
    await app.waitFor("text:/^Chat can read files in it/");
    await app.press("role:button[Cancel]");
    await asked(app, "notes/workshop-summary.md");
    expect(app.count("text:Workshop · /Samples/Workshop")).toBe(0);
    expect(app.enabled("role:button[Allow]")).toBe(false);
    expect(app.enabled("role:button[Deny]")).toBe(true);
  }, 60_000);
}
