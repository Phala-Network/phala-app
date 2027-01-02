// Moves of files in a folder: what is asked before a plan, what the reply says of it, and how it goes back. A package without them shows nothing of it.
import { expect, open, test } from "nsh/test";
import { folderMover } from "./folder-move";

const start = async ({ trouble = "", width = 1280, height = 800 } = {}) => {
  const app = await open("../demo/Moves.tsx", { platform: "windows", width, height, storage: { trouble } });
  await app.waitFor("label:/^Where this chat works: /", { timeout: 20_000 });
  await app.press("label:/^Where this chat works: /");
  await app.press("text:Add folder");
  await app.press("role:button[Allow]");
  await app.waitFor("label:/^Where this chat works: Workshop$/");
  return app;
};
type App = Awaited<ReturnType<typeof start>>;
const ask = async (app: App, text = "Sort the workshop files.") => {
  await app.type("id:composer", text);
  await app.press("role:button[Send]");
};
const manual = async (app: App) => {
  await app.press("label:New files, changes and moves: Auto. Auto creates files, changes text files, and moves and renames files without asking.");
  await app.press("role:menuitemradio[Manual]");
  await app.waitFor("label:/^New files, changes and moves: Manual/");
};
const ready = () => new Promise((resolve) => setTimeout(resolve, 700));
const ALLOW = "role:button[Allow]";
const DONE = "text:Everything is in its folder now.";

if (!folderMover) test("an app without moves says nothing of them", async () => {
  const app = await start();
  expect(app.count("label:/^New files, changes and moves: /")).toBe(0);
  await app.press("label:/^Where this chat works: Workshop$/");
  await app.waitFor("text:/^Chat can read the files there/");
  expect(app.count("text:/move/")).toBe(0);
}, 60_000);
else {
  test("Manual shows every file with where from and where to, and Rewind what each is called then", async () => {
    const app = await start();
    await manual(app);
    await ask(app);
    await app.waitFor("label:Move or rename these files? 3 files · 1 hidden character, marked", { timeout: 20_000 });
    expect(app.count("id:move")).toBe(3);
    expect(app.count("text:From")).toBe(3);
    expect(app.count("text:To")).toBe(3);
    for (const name of ["agenda.md", "Workshop/agenda.md", "Screenshot 9.41⟨U+202F⟩AM.png", "Workshop/Studio → garden.png"]) expect([name, app.count(`text:${name}`)]).toEqual([name, 1]);
    expect(app.count("text:/^Close files in other apps before they are moved\\./")).toBe(1);
    // Nothing more is allowed by it.
    expect(app.count("text:/^Until now /")).toBe(0);
    await ready();
    await app.waitUntil(() => app.enabled(ALLOW));
    await app.press(ALLOW);
    await app.waitFor(DONE, { timeout: 30_000 });
    await app.press("label:/^Moved 3 files · /");
    await app.press("label:Moved 3 files");
    expect(app.count("id:move")).toBe(3);
    // No cards: they are seen in the folder.
    expect(app.count("label:/^Open /")).toBe(0);
    await app.press("label:Moved 3 files");
    await app.press("label:More actions >> nth=0");
    await app.press("text:Rewind to here…");
    await app.waitFor("text:Go back to how they were");
    expect(app.count("text:Now")).toBe(3);
    expect(app.count("text:Before")).toBe(3);
    expect(app.count("text:Workshop/Studio → garden.png")).toBe(1);
    expect(app.count("text:Screenshot 9.41⟨U+202F⟩AM.png")).toBe(1);
    await app.press("role:button[Rewind]");
    await app.waitFor("text:This is how it was before your message, which is in the box again.", { timeout: 10_000 });
    await app.press("role:button[OK]");
    // The same plan is possible again.
    await app.press("role:button[Send]");
    await app.waitFor("label:/^Move or rename these files\\?/", { timeout: 20_000 });
  }, 90_000);

  for (const height of [800, 235]) test(`a plan of 32 files is allowed only after its end was in view, ${height} px high`, async () => {
    const app = await start({ width: 390, height });
    await manual(app);
    await ask(app, "Sort the photos by month.");
    await app.waitFor("label:Move or rename these files? 32 files", { timeout: 20_000 });
    expect(app.count("id:move")).toBe(32);
    await ready();
    expect(app.enabled(ALLOW)).toBe(false);
    expect(app.count("text:Scroll to the end of the list to allow it.")).toBe(1);
    await app.scroll("id:move >> nth=0", 300);
    await ready();
    expect(app.enabled(ALLOW)).toBe(false);
    for (let i = 0; i < 20 && !app.enabled(ALLOW); i++) {
      await app.scroll("id:move >> nth=0", 400);
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    expect(app.enabled(ALLOW)).toBe(true);
    // Who looks at the beginning again has still seen all of it.
    await app.scroll("id:move >> nth=0", -1200);
    await ready();
    expect(app.enabled(ALLOW)).toBe(true);
    for (const what of ["role:button[Deny]", ALLOW]) {
      const { x, y, width, height: high } = app.layout(what)!;
      expect([what, x >= 0, y >= 0, x + width <= 390, y + high <= height]).toEqual([what, true, true, true, true]);
    }
    await app.press(ALLOW);
    await app.waitFor("label:Moved 32 files", { timeout: 30_000 });
  }, 90_000);

  test("a folder allowed for less is asked about also in Auto, and Deny moves nothing", async () => {
    const app = await start({ trouble: "narrow" });
    await app.press("label:/^Where this chat works: Workshop$/");
    await app.waitFor("text:Chat can read the files there, create new ones and change text files. Before it does more there, it asks you once.");
    await app.keyboard.press("escape");
    await ask(app);
    await app.waitFor("label:/^Move or rename these files\\?/", { timeout: 20_000 });
    await app.waitFor("text:/^Until now Chat could not move files in this folder\\. .+ in every chat using this folder\\. Auto can do this without asking again\\. The names of all visible files .+ leave this device\\./");
    await ready();
    await app.press("role:button[Deny]");
    await app.waitFor(DONE, { timeout: 30_000 });
    await app.press("label:/^You did not allow 3 files to be moved · /");
    await app.waitFor("label:You did not allow 3 files to be moved");
  }, 60_000);

  test("of a plan that was cut short the reply names what was moved and what to check", async () => {
    const app = await start({ trouble: "partly" });
    await ask(app);
    await app.waitFor(DONE, { timeout: 30_000 });
    await app.press("label:/^Moved 1 of 3 files, check the rest · /");
    await app.press("label:Moved 1 of 3 files, check the rest");
    await app.waitFor("label:Check these");
    const at = (what: string) => app.layout(what)!.y;
    expect(at("text:Moved") < at("text:Workshop/agenda.md")).toBe(true);
    expect(at("text:Workshop/agenda.md") < at("text:Check these")).toBe(true);
    expect(at("text:Check these") < at("text:Workshop/Studio → garden.png")).toBe(true);
  }, 60_000);
}
