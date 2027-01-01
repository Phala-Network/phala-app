import { setLocale } from "nsh/i18n";
import { expect, test } from "nsh/test";
import { planRow } from "./PlanSettings";

test("the plan is said as far as the provider tells it, and nobody is told of a free one", () => {
  setLocale("en");
  const place = { id: "1", workspace: "Personal" };
  expect([
    planRow({ ...place, funding: "subscription", plan: { name: "Pro" } }),
    planRow({ ...place, funding: "subscription", plan: { name: "Pro", overflows: true } }).about,
    planRow({ ...place, funding: "subscription", plan: { name: "Pro", inactive: true, overflows: true } }).about,
    planRow({ ...place, funding: "subscription" }).title,
    planRow({ ...place, funding: "credits", withoutPlan: true }).title,
    planRow({ ...place, funding: "credits" }).title,
    planRow(place).title,
  ]).toEqual([{ title: "Pro", about: "Your messages are paid from this plan." }, "When the week is used up, your Balance pays.", "This plan is no longer active.", "Plan", "No plan yet", "Your messages are paid from your Balance.", "What pays could not be read."]);
});
