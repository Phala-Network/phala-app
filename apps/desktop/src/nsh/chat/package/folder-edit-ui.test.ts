// Changes of texts in a folder, and "Rewind to here": what is asked, what the reply says, and what goes back. A package without them shows nothing of it.
import { expect, open, test } from "nsh/test";
import { changeOf } from "./folder-edit-ui";

const start = async (page = "Changes") => {
  const app = await open(`../demo/${page}.tsx`, { platform: "windows", width: 1280, height: 800 });
  await app.waitFor("label:/^Encrypted\\. About this conversation/", { timeout: 20_000 });
  await app.press("label:/^Where this chat works: /");
  await app.press("text:Add folder");
  await app.waitFor("text:/^Chat can read files in it, create new ones and change text files, but not delete any\\./");
  await app.press("role:button[Allow]");
  await app.waitFor("label:/^Where this chat works: Workshop$/");
  return app;
};
type App = Awaited<ReturnType<typeof start>>;
const ask = async (app: App, text = "Move the workshop to Friday.") => {
  await app.type("id:composer", text);
  await app.press("role:button[Send]");
};
const DONE = "text:The workshop is on Friday now.";
const asked = (app: App, title: string) => app.waitFor(`label:${title}`, { timeout: 20_000 });
const ready = () => new Promise((resolve) => setTimeout(resolve, 700));
const rewind = async (app: App) => {
  await app.press("label:More actions >> nth=0");
  await app.press("text:Rewind to here…");
};

if (!changeOf) test("an app without changes of texts offers no Rewind", async () => {
  const app = await open("../demo/Changes.tsx", { platform: "windows", width: 1280, height: 800 });
  await app.waitFor("label:/^Encrypted\\. About this conversation/", { timeout: 20_000 });
  await ask(app);
  await app.waitFor("text:/^This is a sample reply\\./", { timeout: 20_000 });
  await app.press("label:More actions >> nth=0");
  await app.waitFor("text:Delete…");
  expect(app.count("text:Rewind to here…")).toBe(0);
  expect(app.count("label:/^New files and changes: /")).toBe(0);
}, 60_000);
else {
  test("Manual shows a change in its place, whole, by sign and word, and waits for its own press", async () => {
    const app = await start();
    await app.press("label:New files and changes: Auto. Auto creates files and changes text files without asking.");
    await app.press("role:menuitemradio[Manual]");
    await app.waitFor("label:/^New files and changes: Manual/");
    await ask(app);
    await asked(app, "Change this file? plan.md");
    await app.keyboard.press("enter");
    await app.press("role:button[Allow]").catch(() => {});
    expect(app.count("label:Change this file? plan.md")).toBe(1);
    expect(app.count("text:From line 4 · 1 line removed · 2 lines added · 1 hidden character, marked")).toBe(1);
    expect(app.count("text:− Removed")).toBe(1);
    expect(app.count("text:+ Added")).toBe(1);
    // Markdown stays source, with the lines around it.
    expect(app.count("text:/^# Workshop\\n\\n<!-- Ask Kim before this changes -->$/")).toBe(1);
    expect(app.count("text:/^- 12 seats, all taken\\n- \\[Register\\]/")).toBe(1);
    await ready();
    await app.press("role:button[Allow]");
    await asked(app, "Change this file? schedule.csv");
    await ready();
    await app.press("role:button[Deny]");
    await asked(app, "Create this file? invitation.md");
    await ready();
    await app.press("role:button[Allow]");
    await app.waitFor(DONE, { timeout: 30_000 });
    await app.press("label:/^Created invitation\\.md · Changed plan\\.md · You did not allow the change to schedule\\.csv · Read 2 files/");
    await app.press("label:Changed plan.md");
    await app.waitFor("text:/^- Friday, 11 am⟨U\\+200B⟩\\n- Doors open at half past ten$/");
    expect(app.count("label:Open schedule.csv")).toBe(0);
    await app.press("label:Open plan.md");
    await app.waitFor("label:Preview: plan.md");
    await app.waitFor("text:What was changed");
  }, 90_000);

  test("Rewind says first what goes back, then does it and returns the message unsent above the draft", async () => {
    const app = await start();
    await ask(app);
    await app.waitFor(DONE, { timeout: 30_000 });
    await app.type("id:composer", "A later thought");
    await rewind(app);
    await app.waitFor("text:Go back to how they were");
    for (const text of ["plan.md", "schedule.csv", "invitation.md"]) expect(app.count(`text:${text}`) > 0).toBe(true);
    expect(app.count("text:New files go to the trash")).toBe(1);
    expect(app.count("text:/^Stay as they are/")).toBe(0);
    await app.press("role:button[Rewind]");
    await app.waitFor("text:This is how it was before your message, which is in the box again.", { timeout: 10_000 });
    expect(app.count(DONE)).toBe(0);
    expect(app.value("id:composer")).toBe("Move the workshop to Friday.\n\nA later thought");
    // It can be asked again, and finds the files as they were.
    await app.press("role:button[OK]");
    await app.press("role:button[Send]");
    await app.waitUntil(() => app.count("text:/^This is how it was before/") === 0);
  }, 90_000);

  test("a folder allowed for less is asked about once, and a former text is kept until it is saved or given up", async () => {
    const app = await start("FormerText");
    await ask(app);
    // Auto asks too, as this is more than the folder was allowed for.
    await asked(app, "Change this file? plan.md");
    expect(app.count("text:Until now Chat could not change files in this folder. Allow also lets it create files and change text files there from now on, in every chat with this folder. Auto then does not ask.")).toBe(1);
    await ready();
    await app.press("role:button[Allow]");
    await app.waitFor(DONE, { timeout: 30_000 });
    await app.waitFor("label:/^Changed schedule\\.csv · Created invitation\\.md|Could not verify the change to plan\\.md/");
    expect(app.count("label:Open plan.md")).toBe(0);
    const FORMER = "text:/^A change to plan\\.md \\(.+\\) could not be verified\\./";
    await app.waitFor(FORMER);
    const save = "label:/^Save the former text of plan\\.md \\(.+\\) as a new file$/";
    // Nothing was saved, so nothing is given up.
    await app.press(save);
    await ready();
    expect(app.count(FORMER)).toBe(1);
    await app.press("label:/^Discard the former text of plan\\.md \\(.+\\)$/");
    await app.press("role:button[Cancel]");
    expect(app.count(FORMER)).toBe(1);
    await rewind(app);
    await app.waitFor("text:/^Stay as they are/");
    await app.press("role:button[Cancel]");
    // At its folder too, for a chat that is gone.
    await app.press("label:/^Account/");
    await app.press("text:Settings");
    await app.press("role:tab[Privacy and security]");
    await app.waitFor("text:/A change could not be verified\\./");
    await app.press(`${save} >> nth=0`);
    await app.waitUntil(() => app.count("text:/A change could not be verified\\./") === 0);
    expect(app.count(FORMER)).toBe(0);
  }, 90_000);

  test("a folder that could only be read is asked about before the first new file, for every chat with it", async () => {
    const app = await start("FormerText");
    await ask(app, "Save a summary and a budget of the workshop.");
    await app.waitFor("label:/^Create this file\\? /", { timeout: 20_000 });
    expect(app.count("text:Until now Chat could only read this folder. Allow also lets it create files there from now on, in every chat with this folder. Auto then does not ask.")).toBe(1);
  }, 60_000);

  const trouble = async (kind: string, width: number, height: number) => {
    const app = await open("../demo/Troubles.tsx", { platform: "windows", width, height, storage: { trouble: kind } });
    await app.waitFor("label:/^Where this chat works: /", { timeout: 20_000 });
    await app.press("label:/^Where this chat works: /");
    await app.press("text:Add folder");
    await app.press("role:button[Allow]");
    await app.waitFor("label:/^Where this chat works: Workshop$/");
    return app;
  };
  const ALLOW = "role:button[Allow]";

  test("a change is allowed only while it is in the window, also below four notices on a small one", async () => {
    const app = await trouble("notices", 390, 600);
    await ask(app);
    // What is asked for more stands above the change and leaves it out of view.
    await asked(app, "Change this file? plan.md");
    await ready();
    expect(app.enabled(ALLOW)).toBe(false);
    expect(app.count("text:Scroll to the text to allow it.")).toBe(1);
    await app.scroll("id:added", 200);
    await app.waitUntil(() => app.enabled(ALLOW));
    await app.press(ALLOW);
    await app.waitFor(DONE, { timeout: 30_000 });
    await app.waitFor("label:/^Discard the former text of plan\\.md/ >> nth=3");
    await app.press("label:/^New files and changes: Auto/");
    await app.press("role:menuitemradio[Manual]");
    await ask(app);
    await asked(app, "Change this file? plan.md");
    await app.scroll("id:added", 60);
    await app.waitUntil(() => app.enabled(ALLOW));
    for (const what of ["id:removed", "id:added", "role:button[Deny]", ALLOW, "id:composer"]) {
      const { x, y, width, height } = app.layout(what)!;
      expect([what, x >= 0, y >= 0, x + width <= 390, y + height <= 600]).toEqual([what, true, true, true, true]);
    }
  }, 120_000);

  test("in a very low window a change can still be brought into view and allowed", async () => {
    const app = await trouble("notices", 390, 235);
    await ask(app);
    await asked(app, "Change this file? plan.md");
    await ready();
    expect(app.enabled(ALLOW)).toBe(false);
    for (let i = 0; i < 20 && !app.enabled(ALLOW); i++) {
      await app.scroll("id:added", 24);
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    expect(app.enabled(ALLOW)).toBe(true);
  }, 60_000);

  test("Rewind asks again before it does something that was not on its list", async () => {
    const app = await trouble("restored", 1280, 800);
    await ask(app);
    await app.waitFor(DONE, { timeout: 30_000 });
    await rewind(app);
    await app.waitFor("text:/^Stay as they are/");
    expect(app.count("text:New files go to the trash")).toBe(0);
    await app.press("role:button[Rewind]");
    await app.waitFor("text:Something has changed since. Look at the list again.");
    expect(app.count("text:New files go to the trash")).toBe(1);
    expect(app.count(DONE)).toBe(1);
    await app.press("role:button[Rewind]");
    await app.waitFor("text:This is how it was before your message, which is in the box again.", { timeout: 10_000 });
  }, 90_000);

  test("with a rewind that waits for its folder, the next message is told at once that its folder is away", async () => {
    const app = await trouble("away", 1280, 800);
    await ask(app);
    await app.waitFor(DONE, { timeout: 30_000 });
    await rewind(app);
    await app.press("role:button[Rewind]");
    await app.waitFor("text:/^The rewind waits for .+ which can leave some files changed or only partly written\\. Both take the chat back, also behind newer messages\\.$/");
    await app.waitFor("text:/^“Workshop” was not found\\./");
    await app.type("id:composer", "Hello");
    expect(app.enabled("role:button[Send]")).toBe(false);
    await app.press("role:button[End here]");
    await app.waitFor("text:/^This is how it was before your message, .+ stayed as they are: /", { timeout: 10_000 });
  }, 90_000);

  test("an End here that fails is said", async () => {
    const app = await trouble("stuck", 1280, 800);
    await ask(app);
    await app.waitFor(DONE, { timeout: 30_000 });
    await rewind(app);
    await app.press("role:button[Rewind]");
    await app.press("role:button[End here]");
    await app.waitFor("text:It could not be ended. Try again.");
    expect(app.count("role:button[End here]")).toBe(1);
  }, 90_000);
}
