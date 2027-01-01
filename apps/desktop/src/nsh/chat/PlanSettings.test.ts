import { setLocale } from "nsh/i18n";
import { expect, test } from "nsh/test";
import { planRow } from "./PlanSettings";

test("the plan is said as far as the provider tells it, and nobody is told of a free one", () => {
  setLocale("en");
  const place = { id: "1", workspace: "Personal" };
  const selected = { ...place, funding: "subscription" } as const;
  expect(planRow({ ...selected, withoutPlan: true, plan: { name: "Old plan" } }).title).toBe("No plan yet");
  expect(planRow({ ...selected, failed: true }).title).toBe("Plan selected");
  expect(planRow({ ...selected, plan: { name: "Pro", usedPercent: 100 } }).about).toBeUndefined();
  expect(planRow({ ...selected, plan: { name: "Pro", overflows: true } }).about).toBe("Balance use is enabled after the allowance runs out.");
  expect(planRow({ ...selected, plan: { inactive: true, overflows: true } }).about).toBe("This plan is no longer active.");
  expect(planRow({ ...place, funding: "credits", withoutPlan: true }).title).toBe("No plan yet");
  expect(planRow({ ...place, funding: "credits" }).title).toBe("Pays from Balance");
  expect(planRow(place).title).toBe("Payment method unknown");
});
