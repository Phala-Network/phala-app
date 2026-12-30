import { expect, test } from "nsh/test";
import { lacking } from "./receipts";

const route = { type: "route.selected", target_route_id: "near:z-ai/glm-5.3" };
const upstream = { type: "upstream.verified", result: "verified", required: true };
const receipt = { model: "z-ai/GLM-5.3", event_log: [{ type: "request.received" }, route, upstream] };

test("a receipt counts only for the model asked for, on hardware that had to be verified and was", () => {
  const holds = (change: object, model = "z-ai/glm-5.3") => lacking({ ...receipt, ...change }, model) === undefined;
  expect([holds({}), holds({ event_log: [route, route, upstream, upstream] })]).toEqual([true, true]);
  const wrong = [
    { model: "z-ai/glm-4" }, { model: undefined },
    { event_log: undefined }, { event_log: [] }, { event_log: [null, route] }, { event_log: [upstream] },
    { event_log: [route, { ...upstream, result: "failed" }] }, { event_log: [route, { ...upstream, required: false }] }, { event_log: [route, { ...upstream, required: "true" }] },
    { event_log: [route, upstream, { ...upstream, result: "skipped" }] },
    { event_log: [{ ...route, target_route_id: "near:z-ai/glm-4" }, upstream] }, { event_log: [{ ...route, target_route_id: "z-ai/glm-5.3" }, upstream] }, { event_log: [route, { ...route, target_route_id: "near:other" }, upstream] },
  ];
  expect(wrong.filter((change) => holds(change))).toEqual([]);
  expect(holds({}, "z-ai/glm-5.3-air")).toBe(false);
});
