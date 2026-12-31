import { setLocale } from "nsh/i18n";
import { expect, test } from "nsh/test";
import type { Funding } from "./account-store";
import { aboutPayer, fundingLabel, whatIsLeft } from "./account-usage";

test("the balance is said to pay only where the provider says so", () => {
  setLocale("en");
  const texts = (funding?: Funding) => {
    const payer = { id: "studio/", workspace: "Studio", funding, balance: { amount: 12.4, currency: "USD" } };
    return [aboutPayer(payer), fundingLabel(payer), whatIsLeft(payer)];
  };
  expect(texts("credits")).toEqual(["Balance $12.40", "Balance", "$12.40"]);
  expect(texts()).toEqual(["", "", undefined]);
});
