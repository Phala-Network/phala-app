import { expect, open, test } from "nsh/test";
import { history, type OldData, openedChat, packageOf, plainChat, said } from "./engine/old-chats-fixture";

const messages = history(said("m1", null, "user", "When is high tide?"), said("m2", "m1", "assistant", "At six", { followUps: ["And low tide?"] }));
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const reply = '<details type="tool_calls" done="true" id="c" name="find_boats" arguments="&quot;{\\&quot;harbour\\&quot;: \\&quot;Lisbon\\&quot;}&quot;" result="&quot;Two of them&quot;" files="" embeds="">\n<summary>Tool Executed</summary>\n</details>\nTwo.';
const data: OldData = {
  chats: [plainChat("a", "Tides", { history: messages }, { meta: { tags: ["sea"] } }), openedChat("b", "Boats", history(said("m1", null, "user", "Sails?"), said("m2", "m1", "assistant", reply, { files: [{ type: "image", url: PNG, name: "Two boats" }] })))],
  unread: [{ id: "c", failed: true }], manifest: { account: { id: "demo", email: "a@example.com" } },
};

async function choose(app: Awaited<ReturnType<typeof open>>) {
  await app.press("label:/^Account: /");
  await app.waitFor("text:Settings");
  await app.press("text:Settings");
  await app.press("role:tab[Data]");
  await app.press("label:Import chats");
  await app.press("label:Choose file");
}

test("old chats: what will be missing is said before, and what came of it after, and a second time adds nothing", async () => {
  const app = await open("./demo/Bare.tsx", { platform: "windows", width: 1280, height: 900 });
  await app.waitFor("label:/^Account: /", { timeout: 20_000 });
  const file = await packageOf(data);
  app.onPick(() => [{ name: "redpill-chats.zip", data: file }]);
  await choose(app);
  await app.waitFor("label:Import and check");
  const before = app.texts();
  for (const told of ["2 new chats from RedPill", "From the RedPill account a@example.com.", "1 chat could not be read in the old app.", "1 tag stays behind.", "1 reply loses its suggested questions or token counts."]) expect(before).toContain(told);
  await app.press("label:Import and check");
  await app.waitFor("text:/^Done. Everything in the file is saved/", { timeout: 20_000 });
  for (const told of ["2 chats are new here.", "4 messages were added in all."]) expect(app.texts()).toContain(told);
  await app.press("label:Close");
  await app.waitFor("text:Tides");
  await app.press("text:Boats");
  await app.press("label:Used a tool: find_boats");
  await app.waitFor("text:Two of them");
  expect(app.texts().some((text) => text.includes('"harbour": "Lisbon"'))).toBe(true);
  await app.press("label:/Two boats/");
  await app.press("label:Close");
  await choose(app);
  await app.waitFor("label:Import and check");
  expect(app.texts()).toContain("2 chats are here already. What is new in them is added.");
  await app.press("label:Import and check");
  await app.waitFor("text:2 chats were here already, complete.", { timeout: 20_000 });
}, 90_000);

test("old chats of another account are told apart, and none come before the recovery code is saved", async () => {
  const app = await open("./demo/Bare.tsx", { platform: "windows", width: 1280, height: 900 });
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
