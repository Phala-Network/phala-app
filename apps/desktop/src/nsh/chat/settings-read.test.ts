import { expect, open, test } from "nsh/test";
import { toJson } from "./engine/history";
import { memoryValues, plainStorage } from "./engine/storage";
import { encode } from "./engine/stored";

const FIELD = "label:Custom instructions";
const ACCOUNT = "redpill-demo";
const options = { platform: "windows", width: 1280, height: 800 } as const;

/** What the demo keeps, with these settings and no chat. */
async function kept(settings: string): Promise<Record<string, string>> {
  const values = memoryValues();
  const prefix = `demo.chats6.${ACCOUNT}.`;
  await plainStorage(values, prefix).write({ chat: ACCOUNT, id: ACCOUNT, revision: 1, data: settings });
  return { ...Object.fromEntries(await values.entriesOf("")), [`demo.seeded.${prefix}`]: "1" };
}

type App = Awaited<ReturnType<typeof open>>;
async function openSettings(app: App) {
  await app.press("label:/^Account: /");
  await app.waitFor("text:Settings");
  await app.press("text:Settings");
  await app.press("role:tab[Chat]");
  await app.waitFor(FIELD);
}

const others = ["label:Remember things across chats", "label:Add to the list"];
/** Whether they can be changed: the instructions, and what is remembered in the part beside. */
async function enabled(app: App) {
  const instructions = app.enabled(FIELD);
  await app.press("role:tab[Memory]");
  await app.waitFor(others[0]!);
  return [instructions, ...others.map((what) => app.enabled(what))];
}

test("the instructions that are stored are shown, and can be changed", async () => {
  const app = await open("./demo/Bare.tsx", { ...options, storage: await kept(encode({ instructions: "Be brief." })) });
  await app.waitFor("label:/^Account: /", { timeout: 20_000 });
  await openSettings(app);
  expect(app.value(FIELD)).toBe("Be brief.");
  expect(await enabled(app)).toEqual([true, true, true]);
  await app.press("role:tab[Chat]");
  await app.waitFor(FIELD);
  await app.type(FIELD, " And kind.");
  await app.press("label:Close");
  await app.waitUntil(() => Object.values(app.storage()).some((value) => value.includes("Be brief. And kind.")));
}, 60_000);

for (const [state, told] of [["Chats loading", "Loading your settings…"], ["Chats cannot be read", "Your settings could not be read."]] as const) {
  test(`nothing can be written over instructions that were not read: ${state}`, async () => {
    const app = await open("./demo/Bare.tsx", options);
    await app.waitFor("label:/^Account: /", { timeout: 20_000 });
    await app.press("label:Demo");
    await app.press(`text:${state}`);
    await openSettings(app);
    await app.waitFor(`text:${told}`);
    expect(await enabled(app)).toEqual([false, false, false]);
  }, 60_000);
}

test("nothing can be written over settings of a newer version", async () => {
  const newer = JSON.stringify({ version: 99, value: { other: 1 } });
  const storage = await kept(newer);
  const app = await open("./demo/Bare.tsx", { ...options, storage });
  await app.waitFor("label:/^Account: /", { timeout: 20_000 });
  await openSettings(app);
  await app.waitFor("text:/saved by another version of this app/");
  expect(await enabled(app)).toEqual([false, false, false]);
}, 60_000);

/** Chooses a file with a chat, instructions and a memory, and turns on all that can be. */
async function chooseFile(app: App) {
  const chat = { id: "imported", title: "From the file", createdAt: 1, updatedAt: 1, chosen: {}, messages: [{ role: "user" as const, id: "asked", parentId: null, createdAt: 1, parts: [{ type: "text" as const, text: "Hello" }] }] };
  const file = toJson([chat], [], { instructions: "From the file.", memories: [{ id: "m", text: "Lives in Lisbon.", createdAt: 1 }] }, 1);
  app.onPick(() => [{ name: "conversations.json", data: new TextEncoder().encode(file) }]);
  await app.press("label:/^Account: /");
  await app.waitFor("text:Settings");
  await app.press("text:Settings");
  await app.press("role:tab[Chat]");
  await app.press("label:Import chats");
  await app.press("label:Choose file");
  await app.waitFor("text:Also in the file");
}

test("an import adds the settings of its file to those that were read", async () => {
  const app = await open("./demo/Bare.tsx", { ...options, storage: await kept(encode({ instructions: "" })) });
  await app.waitFor("label:/^Account: /", { timeout: 20_000 });
  await chooseFile(app);
  for (const name of ["Custom instructions", "Memory"]) await app.press(`role:switch[${name}]`);
  await app.press("label:Import (1)");
  await app.waitFor("text:/The settings from the file are saved/");
  await app.waitUntil(() => Object.values(app.storage()).some((value) => value.includes("From the file.") && value.includes("Lives in Lisbon.")));
}, 60_000);

test("an import leaves settings of a newer version alone, and does not say that it saved any", async () => {
  const newer = JSON.stringify({ version: 99, value: { other: 1 } });
  const app = await open("./demo/Bare.tsx", { ...options, storage: await kept(newer) });
  await app.waitFor("label:/^Account: /", { timeout: 20_000 });
  await chooseFile(app);
  await app.waitFor("text:/saved by another version of this app/");
  expect(["Custom instructions", "Memory"].map((name) => app.enabled(`role:switch[${name}]`))).toEqual([false, false]);
  await app.press("label:Import (1)");
  await app.waitFor("text:/1 chat imported/");
  expect(app.texts().filter((text) => text.includes("settings from the file"))).toEqual([]);
  expect(Object.values(app.storage()).filter((value) => value.includes("From the file.") || value.includes("Lives in Lisbon."))).toEqual([]);
}, 60_000);
