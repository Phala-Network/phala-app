import { effect, lifecycle, type ResourceControls } from "nsh";
import type { AccountBalance, ConfidentialProfile } from "../../shared/contracts";
import { t } from "../i18n";
import { formatMoney, inLanguage } from "../../shared/lib/intl";

const resetDate = inLanguage((language) => new Intl.DateTimeFormat(language, {
  month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
}));

export function weeklyUsage(balance: AccountBalance): string | undefined {
  if (!balance.subscriptionInactive && balance.usedPercent == null) return balance.planName ?? undefined;
  const percent = balance.usedPercent ?? 0;
  const usage = balance.subscriptionInactive ? t("balance.inactive")
    : balance.planName ? t("balance.planUsage", { plan: balance.planName, percent }) : t("balance.weeklyUsage", { percent });
  const reset = balance.resetsAt ? Date.parse(balance.resetsAt) : NaN;
  return Number.isFinite(reset) ? `${usage}\n${t("balance.resets", { date: resetDate().format(reset) })}` : usage;
}

/**
 * What a plan with nothing left means. The service then takes the balance only
 * where the key may use it, and refuses the requests otherwise; where it is not
 * known which of them holds, only the end of the plan is said.
 */
export function usedUpPlan({ auth }: ConfidentialProfile, balance: AccountBalance): { text: string; paysOn: boolean; empty: boolean } | undefined {
  const account = auth.kind === "oauth" ? auth : undefined;
  if (balance.subscriptionInactive || (balance.funding ?? account?.funding) === "credits" || (balance.usedPercent ?? 0) < 100) return undefined;
  const beyond = balance.overflowToCredits ?? account?.overflowToCredits;
  const left = balance.balanceUsd == null ? undefined : Number(balance.balanceUsd);
  const paysOn = beyond === true && left !== undefined && left > 0;
  const empty = beyond === true && left !== undefined && left <= 0;
  const reset = balance.resetsAt ? Date.parse(balance.resetsAt) : NaN;
  const then = paysOn ? t("balance.paysOn") : empty ? t("balance.empty") : beyond === false ? t("balance.refused") : "";
  const usedUp = Number.isFinite(reset) ? t("balance.usedUpUntil", { date: resetDate().format(reset) }) : t("balance.usedUp");
  return { text: then ? t("balance.usedUpThen", { usedUp, then }) : usedUp, paysOn, empty };
}

/** The plan pays, or there is no balance to show. */
export function showsPlan({ auth }: ConfidentialProfile, balance: AccountBalance): boolean {
  const funding = balance.funding ?? (auth.kind === "oauth" ? auth.funding : undefined);
  return balance.subscriptionInactive || funding === "subscription" || balance.balanceUsd == null;
}

/** What is left to pay with. */
export const whatIsLeft = (profile: ConfidentialProfile, balance: AccountBalance): string | undefined =>
  showsPlan(profile, balance) ? weeklyUsage(balance)?.replace("\n", " · ") : t("overview.balance", { amount: formatMoney(Number(balance.balanceUsd)) });

/** Refresh after returning from billing and once a minute while the account is visible. */
export function followBalance<T>(enabled: () => boolean, balances: ResourceControls<T>) {
  let active = lifecycle() === "active";
  effect(() => {
    const wasActive = active;
    active = lifecycle() === "active";
    if (!active || !enabled() || balances.loading()) return;
    if (!wasActive) {
      balances.refetch();
      return;
    }
    const timer = setTimeout(balances.refetch, 60_000);
    return () => clearTimeout(timer);
  });
}
