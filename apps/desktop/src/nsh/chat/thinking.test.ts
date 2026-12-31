import { expect, test } from "nsh/test";
import { chatModels, reasoningOf } from "./engine/wire";
import { thinkingLevels } from "./thinking";

const model = (reasoning?: unknown) => chatModels({ data: [{ id: "m", reasoning }] })[0]!;
const names = (reasoning?: unknown) => thinkingLevels(model(reasoning)).map(({ value, name }) => `${value}=${name.replace("thinking.", "")}`);

test("every level the catalog lists has a word of its own, the shortest first", () => {
  expect(names({ mandatory: false, supported_efforts: ["max", "high", "low", "none"], default_effort: "high" })).toEqual(["none=off", "low=quick", "high=standard", "max=longest"]);
  expect(names({ mandatory: true, supported_efforts: ["high", "medium", "low"], default_effort: "medium" })).toEqual(["low=quick", "medium=standard", "high=deep"]);
  expect(names({ mandatory: false, supported_efforts: ["xhigh", "high", "medium", "low"], default_effort: "low" })).toEqual(["low=quick", "medium=standard", "high=deep", "xhigh=longest"]);
});

test("a model whose default is not known can go back to it, and one that must think has no off", () => {
  expect(names({ mandatory: true, supported_efforts: ["max", "high", "low", "none"] })).toEqual(["=auto", "low=quick", "high=standard", "max=longest"]);
});

test("without a list there is on and off if thinking is optional, else nothing to choose", () => {
  expect(names({ mandatory: false, default_enabled: true })).toEqual(["off=off", "on=on"]);
  expect(model({ mandatory: false, default_enabled: false }).thinking?.usual).toBe("off");
  expect([names({ mandatory: true }), names({ mandatory: true, supported_efforts: ["high"], default_effort: "high" }), names(null), names()]).toEqual([[], [], [], []]);
});

test("a level goes out as the gateway takes it", () => {
  expect(["none", "max", "on", "off"].map(reasoningOf)).toEqual([{ effort: "none" }, { effort: "max" }, { enabled: true }, { enabled: false }]);
});
