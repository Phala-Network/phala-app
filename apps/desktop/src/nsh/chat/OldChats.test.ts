import { expect, open, test } from "nsh/test";
import { toJson } from "./engine/history";
import { device, readPackage } from "./engine/old-chats-device";
import { memoryStorage } from "./engine/storage";
import { offered } from "./engine/trial";
import { reviewed } from "./OldChats";
import { history, type OldData, openedChat, packageOf, plainChat, said } from "./engine/old-chats-fixture";

const backupWarning = "If you restored projects from a backup or chats from an incomplete backup, this import may duplicate them and bring back deleted messages.";
const messages = history(said("m1", null, "user", "When is high tide?"), said("m2", "m1", "assistant", "At six", { followUps: ["And low tide?"] }));
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const reply = '<details type="tool_calls" done="true" id="c" name="find_boats" arguments="&quot;{\\&quot;harbour\\&quot;: \\&quot;Lisbon\\&quot;}&quot;" result="&quot;Two of them&quot;" files="" embeds="">\n<summary>Tool Executed</summary>\n</details>\nTwo.';
const data: OldData = {
  chats: [plainChat("a", "Tides", { history: messages }, { meta: { tags: ["sea"] } }), openedChat("b", "Boats", history(said("m1", null, "user", "Sails?"), said("m2", "m1", "assistant", reply, { files: [{ type: "image", url: PNG, name: "Two boats" }] })))],
  unread: [{ id: "c", failed: true }], manifest: { account: { id: "demo", email: "a@example.com" } },
};

async function choose(app: Awaited<ReturnType<typeof open>>, enabled = true) {
  await app.press("label:/^Account: /");
  await app.waitFor("text:Settings");
  await app.press("text:Settings");
  await app.press("role:tab[Chat]");
  expect(app.texts().some((text) => text.includes("RedPill Chat"))).toBe(enabled);
  await app.press("label:Import chats");
  expect(app.texts().some((text) => text.includes("RedPill Chat"))).toBe(enabled);
  await app.press("label:Choose file");
}

test("old chats: what will be missing is said before, and what came of it after, and a second time adds nothing", async () => {
  const app = await open("./demo/OldChats.tsx", { platform: "windows", width: 1280, height: 900 });
  await app.waitFor("label:/^Account: /", { timeout: 20_000 });
  const file = await packageOf(data);
  app.onPick(() => [{ name: "redpill-chats.zip", data: file }]);
  await choose(app);
  await app.waitFor("label:Import and check");
  const before = app.texts();
  expect(before).not.toContain(backupWarning);
  for (const told of ["2 new chats from RedPill", "From the RedPill account a@example.com.", "1 chat could not be read in the old app.", "1 tag stays behind.", "1 reply loses its suggested questions or token counts.", "Keep every part of the file, and your account in the old app, as long as something is missing here. The file is not encrypted. Your chats in the old app are not changed."]) expect(before).toContain(told);
  await app.press("label:Import and check");
  await app.waitFor("text:/^Done, but something is missing/", { timeout: 20_000 });
  for (const told of ["2 chats are new here.", "4 messages were added in all.", "1 chat could not be read in the old app.", "1 tag stays behind.", "1 reply loses its suggested questions or token counts."]) expect(app.texts()).toContain(told);
  // What is lost is said of the chat that loses it.
  expect(app.texts().filter((text) => text === "Tides").length).toBe(2);
  expect(app.texts().some((text) => text.startsWith("Keep every part of the file"))).toBe(true);
  await app.press("label:Close");
  await app.waitFor("text:Tides");
  await app.press("text:Boats");
  await app.press("label:Used a tool: find_boats");
  await app.waitFor("text:Two of them");
  expect(app.texts().some((text) => text.includes('"harbour": "Lisbon"'))).toBe(true);
  await app.press("label:/Two boats/");
  await app.press("label:Close");
  await app.press("label:/^Account: /");
  await app.press("text:Settings");
  await app.press("role:tab[Chat]");
  await app.press("label:Import chats");
  await app.waitFor("text:1 tag stays behind.");
  await app.press("label:Another file");
  await app.press("label:Choose file");
  await app.waitFor("label:Import and check");
  expect(app.texts()).toContain("2 chats are here already and will be skipped.");
  await app.press("label:Import and check");
  await app.waitFor("text:2 chats were here already.", { timeout: 20_000 });
}, 90_000);

test("the preview warns about returning messages after an incomplete backup was restored", async () => {
  const app = await open("./demo/OldChats.tsx", { platform: "windows", width: 1280, height: 900 });
  await app.waitFor("label:/^Account: /", { timeout: 20_000 });
  const trip = await (await readPackage(data)).read("a");
  const backup = toJson([trip], [], { instructions: "" }, 1, new Set([trip.id]));
  app.onPick(() => [{ name: "partial.json", data: new TextEncoder().encode(backup) }]);
  await choose(app);
  await app.waitFor("label:Import (1)");
  await app.press("label:Import (1)");
  await app.waitFor("text:Tides");
  const file = await packageOf(data);
  app.onPick(() => [{ name: "redpill-chats.zip", data: file }]);
  await choose(app);
  await app.waitFor("label:Import and check");
  expect(app.texts()).toContain(backupWarning);
}, 60_000);

test("old chats of another account are told apart, and none come before the recovery code is saved", async () => {
  const app = await open("./demo/OldChats.tsx", { platform: "windows", width: 1280, height: 900 });
  await app.waitFor("label:/^Account: /", { timeout: 20_000 });
  await app.press("label:Demo");
  await app.press("text:First sign-in");
  await app.waitFor("label:/^Continue with Face ID/");
  await app.press("label:/^Continue with Face ID/");
  await app.waitFor("label:/^Account: /", { timeout: 20_000 });
  const file = await packageOf({ ...data, manifest: { account: { id: "other", email: "b@example.com" } } });
  app.onPick(() => [{ name: "redpill-chats.zip", data: file }]);
  await choose(app);
  await app.waitFor("text:/^Save your recovery code first/");
  expect(app.texts().filter((text) => text === "Import and check" || text.startsWith("These chats are from another RedPill account, b@example.com"))).toHaveLength(1);
  await app.press("label:Save your recovery code");
  await app.press("label:Show recovery code");
  await app.waitFor("label:I wrote it down");
  await app.press("label:I wrote it down");
  await app.waitUntil(() => !app.texts().some((text) => text.includes("recovery code")));
  await choose(app);
  await app.waitFor("label:Import and check");
}, 90_000);

test("while it is switched off the package is a file like any other that is no export", async () => {
  const app = await open("./demo/Bare.tsx", { platform: "windows", width: 1280, height: 900 });
  await app.waitFor("label:/^Account: /", { timeout: 20_000 });
  const file = await packageOf(data);
  app.onPick(() => [{ name: "redpill-chats.zip", data: file }]);
  await choose(app, false);
  await app.waitFor("role:alert");
  expect(app.texts().some((text) => text.includes("RedPill account") || text === "Import and check")).toBe(false);
}, 90_000);

test("a question from the old app has its picture and its text in their order, a document in a reply can be opened, and a tool shows all it was given", async () => {
  const app = await open("./demo/OldChats.tsx", { platform: "windows", width: 1280, height: 900 });
  await app.waitFor("label:/^Account: /", { timeout: 20_000 });
  const asked = said("m1", null, "user", "", { content: [{ type: "text", text: "Before the picture" }, { type: "image_url", image_url: { url: PNG } }, { type: "text", text: "After the picture" }] });
  const tool = (done: boolean) => `<details type="tool_calls" done="${done}" id="c${done}" name="read_chart" arguments="&quot;{\\&quot;path\\&quot;: \\&quot;/sea\\&quot;, \\&quot;depth\\&quot;: 12}&quot;" ${done ? 'result="&quot;Deep&quot;"' : ""} files="" embeds="">\n<summary>Tool</summary>\n</details>`;
  const files = [{ type: "file", id: "log", name: "log.txt" }];
  const file = await packageOf({
    chats: [plainChat("a", "Chart", { history: history(asked, said("m2", "m1", "assistant", `${tool(true)}\n${tool(false)}\nHere it is.`, { files })) })],
    files: [{ id: "log", filename: "log.txt", meta: { content_type: "text/plain" }, text: "Twelve fathoms" }], manifest: data.manifest,
  });
  app.onPick(() => [{ name: "redpill-chats.zip", data: file }]);
  await choose(app);
  await app.waitFor("label:Import and check");
  await app.press("label:Import and check");
  await app.waitFor("text:Done.", { timeout: 20_000 });
  expect(app.texts().some((text) => text.startsWith("Keep every part"))).toBe(false);
  await app.press("label:Close");
  await app.waitFor("text:Chart");
  await app.press("text:Chart");
  await app.waitFor("text:After the picture");
  const places = ["text:Before the picture", "label:/^Open image/", "text:After the picture"].map((one) => {
    const box = app.layout(one);
    if (!box) throw new Error("Missing layout for " + one);
    return box.y;
  });
  expect([...places].sort((a, b) => a - b)).toEqual(places);
  await app.press("label:Used a tool: read_chart");
  expect(app.texts().some((text) => text.includes('"path": "/sea"') && text.includes('"depth": 12'))).toBe(true);
  await app.waitFor("label:Tool did not finish: read_chart");
  // It was no computer of ours.
  expect(app.texts().some((text) => text.startsWith("This is a private computer"))).toBe(false);
  await app.press("label:/log\\.txt/");
  await app.waitFor("text:/Twelve fathoms/");
}, 90_000);

test("who stops the import keeps the settings there are, and a folder asks for its instructions, whatever its id is", async () => {
  const app = await open("./demo/OldChats.tsx", { platform: "windows", width: 1280, height: 900 });
  await app.waitFor("label:/^Account: /", { timeout: 20_000 });
  const file = await packageOf({
    chats: Array.from({ length: 1500 }, (_, n) => plainChat(`c${n}`, `Chat ${n}`, { history: history(said("m1", null, "user", "Hi"), said("m2", "m1", "assistant", "Hello")) })),
    more: { "settings.json": { ui: { system: "Be a pirate." } }, "folders.json": [{ id: "sea", name: "Sea", created_at: 1, data: { system_prompt: "Metric." } }] }, manifest: data.manifest,
  });
  app.onPick(() => [{ name: "redpill-chats.zip", data: file }]);
  await choose(app);
  await app.waitFor("label:Import and check");
  expect(app.texts()).toContain(backupWarning);
  expect(app.texts()).toContain("Instructions of the project “Sea”");
  await app.press("role:switch[Custom instructions]");
  // A press ends only once all it began is done.
  const pressed = app.press("label:Import and check");
  await app.waitFor("label:Stop");
  await app.press("label:Stop");
  await pressed;
  await app.waitFor("text:/^Not everything had its turn/", { timeout: 20_000 });
  expect(app.texts()).toContain("Instructions and memories from the file are not saved yet, as not everything had its turn.");
  await app.press("label:Another file");
  await app.press("label:Close");
  await app.press("label:/^Account: /");
  await app.waitFor("text:Settings");
  await app.press("text:Settings");
  await app.press("role:tab[Chat]");
  await app.waitFor("label:Custom instructions");
  expect(app.value("label:Custom instructions")).not.toContain("Be a pirate.");
}, 90_000);

test("instructions and memories of the file are saved only when nobody changed them while the chats came", () => {
  const memory = (text: string) => ({ id: text, text, createdAt: 1 });
  const chosen = { instructions: "Be brief.", memories: [memory("Lives in Lisbon.")] };
  const before = { instructions: "Be kind." };
  expect(reviewed(chosen, before, undefined)).toEqual({ told: ["Instructions and memories from the file are not saved yet, as not everything had its turn."] });
  const added = reviewed(chosen, before, before);
  expect(added.memories?.[0]?.id === chosen.memories[0]?.id).toBe(false);
  expect(added).toMatchObject({ instructions: "Be kind.\n\nBe brief.", memories: [{ text: "Lives in Lisbon." }], told: ["Your instructions from the file are saved.", "1 memory from the file is saved."] });
  expect(reviewed(chosen, before, { instructions: "Be bold.", memories: [memory("Lives in Lisbon.")] })).toEqual({ told: [
    "The instructions changed or the combined text is too long. The new text was skipped.", "0 of 1 memories from the file are saved. The others are here already, or the list is full.",
  ] });
});


test("reused memory ids and append once survive reopening, a failed read-back never counts as saved", async () => {
  const beforeSwitch = offered.oldChats;
  offered.oldChats = true;
  try {
    const storage = memoryStorage();
    const { engine } = await device(storage);
    const before = { instructions: "Be kind.  ", memories: [{ id: "m", text: "Paris", createdAt: 1 }] };
    expect(await engine.importSettings(engine.state().settings, before)).toBe(true);
    const selected = { instructions: "Be brief.", memories: [{ id: "m", text: "Porto", createdAt: 2 }] };
    const { told, ...change } = reviewed(selected, before, before);
    expect(told.length).toBe(2);
    expect(await engine.importSettings(before, change)).toBe(true);
    engine.dispose();
    const again = await device(storage);
    const now = again.engine.state().settings;
    expect([now.instructions, now.memories?.map((one) => one.text)]).toEqual(["Be kind.  \n\nBe brief.", ["Paris", "Porto"]]);
    expect(reviewed(selected, now, now).instructions).toBe(undefined);
    const bad = await device({ ...storage, stored: async () => [] });
    expect(await bad.engine.importSettings(now, { instructions: "Later" })).toBe(false);
    expect(await again.engine.importSettings(now, { instructions: "Earlier" })).toBe(false);
    again.engine.dispose();
    bad.engine.dispose();
  } finally { offered.oldChats = beforeSwitch; }
});

test("a skipped project prompt can be copied after import and never replaces an accepted one", async () => {
  const app = await open("./demo/OldChats.tsx", { platform: "windows", width: 1280, height: 900 });
  await app.waitFor("label:/^Account: /", { timeout: 20_000 });
  // The demo already has a project with this raw id. The incoming prompt still needs approval.
  const folders = ["Sea", "Land"].map((name) => ({ id: name === "Sea" ? "sample-project" : name, name, data: { system_prompt: name + " prompt." } }));
  const file = await packageOf({ chats: [], more: { "folders.json": folders }, manifest: data.manifest });
  app.onPick(() => [{ name: "redpill-chats.zip", data: file }]);
  await choose(app);
  await app.waitFor("label:Import and check");
  expect(app.texts()).toContain(backupWarning);
  expect(app.texts()).toContain("Instructions of the project “Sea”");
  await app.press("role:switch[Instructions of the project “Land”]");
  for (let run = 0; run < 2; run++) {
    if (run) {
      await app.press("label:Another file");
      await app.press("label:Choose file");
      await app.waitFor("label:Import and check");
      expect(app.texts()).not.toContain(backupWarning);
      expect(app.texts()).not.toContain("Instructions of the project “Sea”");
    }
    await app.press("label:Import and check");
    await app.waitFor("text:Sea prompt.");
    expect(app.texts()).not.toContain("Land prompt.");
  }
}, 90_000);

test("a changed deleted project is off until chosen, with separate permission for instructions", async () => {
  const app = await open("./demo/OldChats.tsx", { platform: "windows", width: 1280, height: 900 });
  await app.waitFor("label:/^Account: /", { timeout: 20_000 });
  const file = (prompt: string) => packageOf({ chats: [], manifest: data.manifest, more: {
    "folders.json": [{ id: "f", name: "Sea", data: { system_prompt: prompt } }],
  } });
  const first = await file("Old");
  const changed = await file("New");
  app.onPick(() => [{ name: "redpill-chats.zip", data: first }]);
  await choose(app);
  await app.waitFor("label:Import and check");
  await app.press("label:Import and check");
  await app.waitFor("text:1 project is new here.");
  await app.press("label:Close");
  await app.waitFor("label:Options for Sea");
  await app.press("label:Options for Sea");
  await app.press("text:Delete project");
  await app.waitFor("text:Delete “Sea”?");
  await app.press("role:button[Delete project]");
  await app.waitUntil(() => !app.count("label:Options for Sea"));
  app.onPick(() => [{ name: "redpill-chats.zip", data: changed }]);
  await app.press("label:/^Account: /");
  await app.press("text:Settings");
  await app.press("role:tab[Chat]");
  await app.press("label:Import chats");
  for (const accept of [false, true]) {
    await app.press("label:Another file");
    await app.press("label:Choose file");
    await app.waitFor("role:switch[Sea]");
    const instructions = "role:switch[Instructions of the project “Sea”]";
    expect(app.enabled(instructions)).toBe(false);
    if (accept) {
      await app.press("role:switch[Sea]");
      expect(app.enabled(instructions)).toBe(true);
    }
    await app.press("label:Import and check");
    await app.waitFor(accept ? "text:1 project is new here." : "text:/^Skipped “Sea”/");
  }
}, 60_000);
