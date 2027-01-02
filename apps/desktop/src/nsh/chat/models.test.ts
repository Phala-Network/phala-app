import { expect, test } from "nsh/test";
import catalog from "./demo/models.json";
import { chatModels } from "./engine/wire";
import { defaultModel, listModels, type ModelGroup, modelName, plainName, remarksOn } from "./models";

const models = chatModels(catalog);
const rows = listModels(models);
const names = (group: ModelGroup) => rows.filter((row) => row.group === group).map(({ model }) => model.name);

test("the real catalog in groups, each model a row of its own, by names without their makers", () => {
  expect({ recommended: names("recommended"), more: names("more"), uncensored: names("uncensored") }).toEqual({
    recommended: ["DeepSeek V4.1 Flash", "Kimi K3.1 Pro", "Qwen4 35B A3B"],
    more: ["Gemma 4 31B", "Qwen2.5 7B Instruct", "GLM 5.3"],
    uncensored: ["Kimi K3.1 Pro Uncensored", "DeepSeek V4.1 Flash Uncensored", "Qwen4 35B A3B Uncensored", "GLM 5.3 Uncensored", "Gemma-4 26B-A4B Uncensored (Heretic)"],
  });
  expect(rows.map(({ group }) => group).join()).toMatch(/^(recommended,)+(more,)+(uncensored,?)+$/);
  expect(rows.filter(({ group }) => group === "uncensored").map(({ model }) => plainName(model)).slice(-2)).toEqual(["GLM 5.3", "Gemma-4 26B-A4B (Heretic)"]);
});

test("only the catalog's word makes a model an uncensored one, not its name", () => {
  expect(listModels(chatModels({ data: [{ id: "a/kimi", uncensored: true }, { id: "b/kimi-uncensored" }] })).map(({ model, group }) => [model.id, group])).toEqual([["b/kimi-uncensored", "more"], ["a/kimi", "uncensored"]]);
});

test("only what sets a model apart is noted", () => {
  const notes = Object.fromEntries(rows.flatMap(({ model }) => { const { note } = remarksOn(model); return note ? [[model.name, note]] : []; }));
  expect(notes).toEqual({
    "DeepSeek V4.1 Flash": "models.why.fast", "Kimi K3.1 Pro": "models.why.best", "Qwen4 35B A3B": "models.why.cheap",
    "Qwen2.5 7B Instruct": "models.textOnly", "GLM 5.3": "models.textOnly", "GLM 5.3 Uncensored": "models.textOnly",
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
  expect(rows.some(({ model }) => model.id === "z-ai/glm-ocr")).toBe(false);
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
