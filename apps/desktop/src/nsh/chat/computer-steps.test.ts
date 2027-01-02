// What a person sees of the work on the computer: one line, and the file in the version that the answer is about.
import { expect, open, test } from "nsh/test";

const start = async () => {
  const app = await open("./demo/Bare.tsx", { platform: "windows", width: 1280, height: 900 });
  await app.waitFor("label:/^Encrypted\\. About this conversation/", { timeout: 20_000 });
  return {
    app,
    ask: async (question: string, answer: string) => {
      await app.type("id:composer", question);
      // The run before it may still be saving its files.
      await app.waitFor("role:button[Send]", { timeout: 20_000 });
      await app.press("role:button[Send]");
      await app.waitFor(`text:/${answer}/`, { timeout: 30_000 });
      await app.waitFor("label:Copy reply", { timeout: 30_000 });
    },
  };
};

test("the work is one line that opens to the steps, and what went wrong on the way is no news", async () => {
  const { app, ask } = await start();
  await ask("Change March to 19.", "the total is 53");
  const line = "label:Worked on the computer · 4 steps";
  await app.waitFor(line);
  expect(app.texts().some((text) => /Thought|error|failed|Looking for/.test(text))).toBe(false);
  await app.press(line);
  // Among them it is marked, with its reason.
  await app.waitFor("text:Exit code: 2");
  await app.press("label:Failed · Looking for the workbook");
  await app.waitFor("text:ls uploads/*.xlsx");
  expect(app.count("text:Exit code: 2")).toBe(1);
  expect(app.count("label:/^Thought/")).toBe(2);
  // The last step is where the work ended, so that one counts.
  await ask("Open the old workbook.", "as it is damaged");
  await app.waitFor("label:Last step failed · 2 steps");
}, 90_000);

test("steps without words for them are still told without their commands", async () => {
  const { app, ask } = await start();
  await ask("Make a sales report.", "No computer was used");
  await app.press("label:Worked on the computer · 9 steps");
  await app.waitFor("label:Changed report.py");
  await app.press("label:/^“python report.py” ended with an error/");
  await app.waitFor("text:/Traceback/");
}, 90_000);

test("who stops the work reads that it was stopped", async () => {
  const { app } = await start();
  await app.type("id:composer", "Change March to 19.");
  await app.press("role:button[Send]");
  await app.waitFor("label:Changing March to 19", { timeout: 20_000 });
  await app.press("label:Stop the reply");
  await app.waitFor("label:Stopped · 2 steps");
}, 60_000);

test("the open file goes on to its new version, with a way back", async () => {
  const { app, ask } = await start();
  await ask("Make a workbook of sales by month.", "total of 50");
  // Alone it has no number.
  expect(app.count("text:/^Version/")).toBe(0);
  await app.press("label:Open sales_by_month.xlsx");
  await app.waitFor("text:16");
  await ask("Change March to 19.", "the total is 53");
  await app.waitFor("text:19");
  expect([app.count("text:16"), app.count("text:Newest version")]).toEqual([0, 1]);
  await app.waitFor("text:/^Version 1 · /");
  await app.waitFor("text:/^Version 2, newest · /");
  await app.press("label:Earlier version");
  await app.waitFor("text:16");
  await app.waitFor("text:Older version");
  expect(app.count("text:19")).toBe(0);
}, 90_000);
