import { expect, open, test } from "nsh/test";

test("the app asks before it quits only while words would be lost, and then does what the user says", async () => {
  const app = await open("./AskPreview.tsx", { platform: "macos", width: 1280, height: 800 });
  await app.waitFor("label:/^Encrypted\\. About this conversation/", { timeout: 20_000 });
  await app.type("id:composer", "How tall is it?");
  await app.submit("id:composer");
  await app.waitFor("label:Copy reply", { timeout: 60_000 });
  await app.press("role:button[Demo]");
  await app.press("text:Nothing can be saved");
  await app.press("label:More actions >> nth=1");
  await app.chooseMenuItem("Edit as document");
  await app.waitFor("id:document");
  await app.type("id:document", "Last words");
  await app.waitFor("text:Not saved");
  const answers = ["Cancel", "Quit Phala"];
  app.onDialog(() => answers.shift()!);
  await app.quitRequest();
  expect([app.dialogs().length, app.quit()]).toEqual([1, false]);
  await app.quitRequest();
  expect([app.dialogs().length, app.quit()]).toEqual([2, true]);

  const calm = await open("./AskPreview.tsx", { platform: "macos", width: 1280, height: 800 });
  await calm.waitFor("label:/^Encrypted\\. About this conversation/", { timeout: 20_000 });
  await calm.quitRequest();
  expect(calm.dialogs()).toEqual([]);
}, 150_000);
