import { setLocale } from "nsh/i18n";
import { expect, test } from "nsh/test";
import type { AccountBalance, ConfidentialProfile, ProfileAuth } from "../../shared/contracts";
import { usedUpPlan } from "./account-balance";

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
