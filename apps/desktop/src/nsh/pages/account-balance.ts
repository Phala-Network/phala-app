import { computed, effect, lifecycle, type ResourceControls } from "nsh";
import type { AccountBalance, AccountFunding, ConfidentialProfile, ServiceProvider } from "../../shared/contracts";
import { t } from "../i18n";
import { formatMoney, inLanguage } from "../../shared/lib/intl";

const resetDate = inLanguage((language) => new Intl.DateTimeFormat(language, {
  month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
}));

/** Phala can report a plan or its reset time without usage; other providers' usage line needs the figure. */
export function weeklyUsage(balance: AccountBalance, provider: ServiceProvider): string | undefined {
  const percent = balance.usedPercent;
  if (provider !== "phala" && !balance.subscriptionInactive && percent == null) return balance.planName ?? undefined;
  const usage = balance.subscriptionInactive ? t("balance.inactive")
    : percent == null ? balance.planName
      : balance.planName ? t("balance.planUsage", { plan: balance.planName, percent }) : t("balance.weeklyUsage", { percent });
  const reset = balance.resetsAt ? Date.parse(balance.resetsAt) : NaN;
  return [usage, Number.isFinite(reset) ? t("balance.resets", { date: resetDate().format(reset) }) : undefined].filter(Boolean).join("\n") || undefined;
}

type ConfirmedBilling = { key: unknown; funding: AccountFunding; overflowToCredits?: boolean | null };

/**
 * The billing the account last reported for a credential. A key's billing never
 * changes, so a refresh that fails or omits it keeps the last report, and only
 * another credential starts over.
 */
export function confirmedBilling(credential: () => unknown, balance: () => AccountBalance | null | undefined) {
  return computed<ConfirmedBilling | undefined>((previous: ConfirmedBilling | undefined) => {
    const key = credential();
    const current = balance();
    const kept = previous?.key === key ? previous : undefined;
    return current?.funding
      ? { key, funding: current.funding, overflowToCredits: current.overflowToCredits ?? kept?.overflowToCredits }
      : kept;
  });
}

/**
 * The money left, where it is known. What Phala reports is its own part alone, and
 * not the Balance that its website shows, so nothing is said or concluded from it.
 */
export const moneyLeft = ({ provider }: Pick<ConfidentialProfile, "provider">, { balanceUsd }: AccountBalance): number | undefined =>
  provider === "phala" || balanceUsd == null ? undefined : Number(balanceUsd);

/**
 * What a plan with nothing left means. The service then takes the balance only
 * where the key may use it, and refuses the requests otherwise; where it is not
 * known which of them holds, only the end of the plan is said.
 */
export function usedUpPlan(profile: ConfidentialProfile, balance: AccountBalance): { text: string; paysOn: boolean; empty: boolean } | undefined {
  const account = profile.auth.kind === "oauth" ? profile.auth : undefined;
  if (balance.subscriptionInactive || (balance.funding ?? account?.funding) === "credits" || (balance.usedPercent ?? 0) < 100) return undefined;
  const beyond = balance.overflowToCredits ?? account?.overflowToCredits;
  const left = moneyLeft(profile, balance);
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

/** The Balance, with its amount where that is known. */
export function balanceText(profile: Pick<ConfidentialProfile, "provider">, balance: AccountBalance): string {
  const left = moneyLeft(profile, balance);
  return left === undefined ? t("profile.balance") : t("overview.balance", { amount: formatMoney(left) });
}

/** What is left to pay with. */
export const whatIsLeft = (profile: ConfidentialProfile, balance: AccountBalance): string | undefined =>
  showsPlan(profile, balance) ? weeklyUsage(balance, profile.provider)?.replace("\n", " · ") : balanceText(profile, balance);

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
