import { setLocale } from "nsh/i18n";
import { expect, test } from "nsh/test";
import type { AccountBalance, ConfidentialProfile, ProfileAuth } from "../../shared/contracts";
import { usedUpPlan, whatIsLeft } from "./account-balance";

const profile = (auth: ProfileAuth): ConfidentialProfile => ({ id: "one", name: "One", provider: "redpill", remoteUrl: "https://example.test", auth, credentialSaved: true });
const plan = profile({ kind: "oauth", accountId: "one", funding: "subscription" });
const balance = (known: Partial<AccountBalance>): AccountBalance => ({
  balanceUsd: "7", canTopUp: true, organizationId: null, grantedUsd: null, scope: { organization: null, workspace: null, workspaceId: null },
  usedPercent: 100, resetsAt: null, planName: "Pro", subscriptionInactive: false, funding: "subscription", overflowToCredits: null, ...known,
});

test("a used-up plan says whether the balance pays on, and nothing that is not known", () => {
  setLocale("en");
  const said = (known: Partial<AccountBalance>, of = plan) => usedUpPlan(of, balance(known))?.text;
  expect([
    said({ overflowToCredits: false }), said({ overflowToCredits: true }), said({ overflowToCredits: true, balanceUsd: "0" }),
    said({}), said({ overflowToCredits: true, balanceUsd: null }),
    said({ funding: null, balanceUsd: null }, profile({ kind: "apiKey" })),
  ]).toEqual([
    "Your plan is used up. Requests are refused, and your balance is not used.",
    "Your plan is used up. Your balance pays now.",
    "Your plan is used up. Requests are refused, as your balance is empty.",
    "Your plan is used up.", "Your plan is used up.", "Your plan is used up.",
  ]);
  expect([said({ usedPercent: 99 }), said({ funding: "credits" }), said({ subscriptionInactive: true })]).toEqual([undefined, undefined, undefined]);
});

test("the Balance of a Phala account has no amount, and its number is no reason to call it empty", () => {
  setLocale("en");
  const phala = (auth: Partial<Extract<ProfileAuth, { kind: "oauth" }>> = {}): ConfidentialProfile => ({ ...plan, provider: "phala", auth: { kind: "oauth", accountId: "one", ...auth } });
  const credits = balance({ funding: "credits", usedPercent: null, planName: null });
  expect([whatIsLeft(plan, credits), whatIsLeft(phala(), credits), whatIsLeft(phala(), { ...credits, funding: null })]).toEqual(["Balance $7.00", "Balance", "Balance"]);
  for (const balanceUsd of ["0", "7"]) {
    expect(usedUpPlan(phala(), balance({ overflowToCredits: true, balanceUsd }))).toEqual({ text: "Your plan is used up.", paysOn: false, empty: false });
  }
  expect(usedUpPlan(phala(), balance({ overflowToCredits: false }))?.text).toBe("Your plan is used up. Requests are refused, and your balance is not used.");
});
