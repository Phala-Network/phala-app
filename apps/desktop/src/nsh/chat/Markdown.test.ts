import { expect, open, test } from "nsh/test";
import { memoryValues, plainStorage } from "./engine/storage";
import { recordsOf } from "./engine/stored";

/** Only its cells make it heavy. Links weigh more, so that there are fewer to read: the tests give a step 2 seconds. With more links their brackets alone would do. */
const TABLE = ["Name", "---", ...Array<string>(27).fill("12.50"), ...Array<string>(15).fill("[1](b)")].map((cell) => `|${`${cell}|`.repeat(60)}`).join("\n");

/** What the demo keeps of a chat whose reply is being written. */
async function writing(text: string): Promise<Record<string, string>> {
  const now = Date.now();
  const values = memoryValues();
  const prefix = "demo.chats6.redpill-demo.";
  const storage = plainStorage(values, prefix);
  const run = { id: "run", model: "m" };
  for (const record of recordsOf({
    id: "chat", title: "Prices", createdAt: now, updatedAt: now, chosen: {}, messages: [
      { role: "user", id: "asked", parentId: null, createdAt: now, parts: [{ type: "text", text: "All prices" }] },
      { role: "assistant", id: "reply", parentId: "asked", createdAt: now, model: run.model, status: "streaming", parts: [], responses: [{ runId: run.id, model: run.model }], run: { id: run.id, cursor: 0, at: now, state: "open" } },
    ],
  })) await storage.write(record);
  const kept = await values.entriesOf("");
  return {
    ...Object.fromEntries(kept), [`demo.seeded.${prefix}`]: "1",
    [`demo.run.${run.id}`]: JSON.stringify({ ...run, before: [], startedAt: now + 1000, pace: 4, reasoning: "", text, verified: true, truncated: false, usage: { inputTokens: 1, outputTokens: 1 } }),
  };
}

test("a table that grows very large becomes text, and is text when its chat is opened again", async () => {
  const options = { platform: "macos", width: 1280, height: 800 } as const;
  const app = await open("./demo/Beside.tsx", { ...options, storage: await writing(TABLE) });
  await app.waitFor("text:Prices", { timeout: 20_000 });
  await app.press("text:Prices");
  await app.waitFor("label:Table options", { timeout: 20_000 });
  const whole = () => app.texts().some((text) => text.includes(TABLE));
  await app.waitUntil(whole, { timeout: 60_000 });
  expect(app.count("label:Table options")).toBe(0);

  const again = await open("./demo/Beside.tsx", { ...options, storage: app.storage() });
  await again.waitFor("text:Prices", { timeout: 20_000 });
  await again.press("text:Prices");
  await again.waitUntil(() => again.texts().some((text) => text.includes(TABLE)), { timeout: 20_000 });
}, 120_000);
