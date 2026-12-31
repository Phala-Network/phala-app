import { expect, test } from "nsh/test";
import catalog from "./demo/models.json";
import { chatModels } from "./engine/wire";
import { asksForVariant, defaultModel, listModels, type ModelGroup, modelName, remarksOn, rowOf } from "./models";

const models = chatModels(catalog);
const rows = listModels(models);
const names = (group: ModelGroup) => rows.filter((row) => row.group === group).map(({ model }) => model.name);
const offered = (...ids: string[]) => chatModels({ data: ids.map((id) => ({ id, name: id, uncensored: /uncensored/i.test(id) })) });
const pairs = (...ids: string[]) => listModels(offered(...ids)).map(({ model, uncensored }) => [model.id, uncensored?.id]);

test("the real catalog in groups, each model once, by names without their makers", () => {
  expect({ recommended: names("recommended"), more: names("more") }).toEqual({
    recommended: ["DeepSeek V4.1 Flash", "Kimi K3.1 Pro", "Qwen4 35B A3B"],
    more: ["Gemma 4 31B", "Qwen2.5 7B Instruct", "GLM 5.3", "Gemma-4 26B-A4B Uncensored (Heretic)"],
  });
  expect(rows.flatMap(({ model, uncensored }) => uncensored ? [[model.id, uncensored.id]] : [])).toEqual([
    ["deepseek/deepseek-v4.1-flash-1214", "phala/deepseek-v4.1-flash-1214-uncensored"],
    ["moonshotai/kimi-k3.1-pro", "phala/kimi-k3.1-pro-uncensored"],
    ["qwen/qwen4-35b-a3b", "phala/qwen4-35b-a3b-uncensored"],
    ["z-ai/glm-5.3", "phala/glm-5.3-uncensored"],
  ]);
});

test("an uncensored variant belongs to the one model of its name, and else has its own row", () => {
  expect(pairs("a/kimi", "phala/Kimi-Uncensored")).toEqual([["a/kimi", "phala/Kimi-Uncensored"]]);
  expect(pairs("phala/kimi-uncensored")).toEqual([["phala/kimi-uncensored", undefined]]);
  // An alias goes from release to release, a variant is of one.
  expect(pairs("a/kimi-latest", "a/kimi-0905", "phala/kimi-0905-uncensored")).toEqual([["a/kimi-latest", undefined], ["a/kimi-0905", "phala/kimi-0905-uncensored"]]);
  expect(pairs("a/kimi-latest", "phala/kimi-0905-uncensored")).toEqual([["a/kimi-latest", undefined], ["phala/kimi-0905-uncensored", undefined]]);
  expect(pairs("a/kimi", "b/kimi", "phala/kimi-uncensored").at(-1)).toEqual(["phala/kimi-uncensored", undefined]);
  // Only the catalog's word counts, not the name.
  expect(listModels(chatModels({ data: [{ id: "a/kimi" }, { id: "b/kimi-uncensored" }] })).some(({ uncensored }) => uncensored)).toBe(false);
});

test("a model is found in its row by its own id and by that of its variant", () => {
  expect(rowOf(rows, "z-ai/glm-5.3")?.model.id).toBe("z-ai/glm-5.3");
  expect(rowOf(rows, "phala/glm-5.3-uncensored")?.model.id).toBe("z-ai/glm-5.3");
  expect(rowOf(rows, "phala/gemma-4-26b-a4b-uncensored")?.model.name).toBe("Gemma-4 26B-A4B Uncensored (Heretic)");
  expect(rowOf(rows, "gone")).toBeUndefined();
});

test("a search asks for the uncensored variant only by that word", () => {
  const row = rowOf(rows, "moonshotai/kimi-k3.1-pro")!;
  const asks = (query: string, of = row) => asksForVariant(of, query, "Uncensored");
  for (const query of ["uncensored", " Uncens", "Kimi K3.1 Pro Unc", "phala/kimi-k3.1-pro-uncensored"]) expect([query, asks(query)]).toEqual([query, true]);
  for (const query of ["", "kimi", "tee", "fast", "best answers", "phala", "phala/kimi", "moonshot", "lora", "refuses", "red", "censor"]) expect([query, asks(query)]).toEqual([query, false]);
  expect(asks("uncensored", rowOf(rows, "google/gemma-4-31b-it"))).toBe(false);
  expect([asksForVariant(row, "无审", "无审查"), asksForVariant(row, "审查", "无审查")]).toEqual([true, false]);
});

test("only what sets a model apart is noted", () => {
  const notes = Object.fromEntries(rows.flatMap(({ model }) => { const { note } = remarksOn(model); return note ? [[model.name, note]] : []; }));
  expect(notes).toEqual({
    "DeepSeek V4.1 Flash": "models.why.fast", "Kimi K3.1 Pro": "models.why.best", "Qwen4 35B A3B": "models.why.cheap",
    "Qwen2.5 7B Instruct": "models.textOnly", "GLM 5.3": "models.textOnly", "Gemma-4 26B-A4B Uncensored (Heretic)": "models.uncensored",
  });
});

test("the default is the first recommended model on offer, then any other, and never an uncensored one", () => {
  const uncensored = models.filter((model) => model.uncensored);
  expect(defaultModel(models)).toBe("deepseek/deepseek-v4.1-flash-1214");
  expect(defaultModel(models.filter(({ id }) => !id.startsWith("deepseek/")))).toBe("moonshotai/kimi-k3.1-pro");
  expect(defaultModel([...uncensored, ...models.filter(({ id }) => id.startsWith("google/"))])).toBe("google/gemma-4-31b-it");
  expect(defaultModel(uncensored)).toBe("");
});

test("the models that only read pages out are not offered, and a chat that has one shows its name", () => {
  expect(rowOf(rows, "z-ai/glm-ocr")).toBeUndefined();
  expect(modelName(models, "z-ai/glm-ocr")).toBe("GLM-OCR");
});

test("a release number stays where two models would have one name", () => {
  const names = (...all: string[]) => chatModels({ data: all.map((name) => ({ id: name, name })) }).map(({ name }) => name);
  expect(names("Flash 1214", "Flash 1214 Uncensored", "Qwen 2.5")).toEqual(["Flash", "Flash Uncensored", "Qwen 2.5"]);
  expect(names("Flash 1214", "Flash 1017")).toEqual(["Flash 1214", "Flash 1017"]);
  expect(names("Flash 1214", "Flash")).toEqual(["Flash 1214", "Flash"]);
});

test("a model that is gone keeps a readable name", () => {
  expect(modelName(models, "openai/gpt-oss-120b")).toBe("gpt-oss-120b");
});
