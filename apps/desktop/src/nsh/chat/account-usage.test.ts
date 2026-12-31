import { setLocale } from "nsh/i18n";
import { expect, test } from "nsh/test";
import type { Funding } from "./account-store";
import { aboutPayer, fundingLabel, payerName, payerState, planOrPlace, whatIsLeft } from "./account-usage";

test("the balance is said to pay only where the provider says so", () => {
  setLocale("en");
  const texts = (funding?: Funding) => {
    const payer = { id: "studio/", workspace: "Studio", funding, balance: { amount: 12.4, currency: "USD" } };
    return [aboutPayer(payer), fundingLabel(payer), whatIsLeft(payer)];
  };
  expect(texts("credits")).toEqual(["Balance $12.40", "Balance", "$12.40"]);
  expect(texts()).toEqual(["", "", undefined]);
});

test("a plan and a balance of one workspace are told apart by their names", () => {
  setLocale("en");
  const payer = { id: "studio/", workspace: "Studio", balance: { amount: 12.4, currency: "USD" }, plan: { name: "Pro", usedPercent: 38 } };
  const texts = (funding?: Funding) => [payerName({ ...payer, funding }), payerState({ ...payer, funding })];
  expect([texts("subscription"), texts("credits"), texts()]).toEqual([["Studio · Pro plan", "38% used"], ["Studio · Balance", "$12.40"], ["Studio", ""]]);
});

test("the account says the plan that pays, else whose balance it is", () => {
  const payer = { id: "studio/", workspace: "Studio", plan: { name: "Pro" } };
  expect([
    planOrPlace({ ...payer, funding: "subscription" }), planOrPlace({ ...payer, funding: "subscription", plan: {} }),
    planOrPlace({ ...payer, funding: "credits" }), planOrPlace(payer), planOrPlace({ id: "", workspace: "" }),
  ]).toEqual(["Pro", "Studio", "Studio", "Studio", ""]);
});
