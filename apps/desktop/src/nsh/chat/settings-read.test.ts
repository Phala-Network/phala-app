import { expect, open, test } from "nsh/test";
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

const others = ["label:Remember things across chats", "label:Open: What is remembered"];

test("the instructions that are stored are shown, and can be changed", async () => {
  const app = await open("./demo/Bare.tsx", { ...options, storage: await kept(encode({ instructions: "Be brief." })) });
  await app.waitFor("label:/^Account: /", { timeout: 20_000 });
  await openSettings(app);
  expect([app.value(FIELD), ...[FIELD, ...others].map((what) => app.enabled(what))]).toEqual(["Be brief.", true, true, true]);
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
    expect([FIELD, ...others].map((what) => app.enabled(what))).toEqual([false, false, false]);
  }, 60_000);
}

test("nothing can be written over settings of a newer version", async () => {
  const newer = JSON.stringify({ version: 99, value: { other: 1 } });
  const storage = await kept(newer);
  const app = await open("./demo/Bare.tsx", { ...options, storage });
  await app.waitFor("label:/^Account: /", { timeout: 20_000 });
  await openSettings(app);
  await app.waitFor("text:/saved by another version of this app/");
  expect([FIELD, ...others].map((what) => app.enabled(what))).toEqual([false, false, false]);
}, 60_000);
