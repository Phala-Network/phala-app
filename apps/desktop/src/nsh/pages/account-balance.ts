import { effect, lifecycle, type ResourceControls } from "nsh";
import type { AccountBalance } from "../../shared/contracts";
import { t } from "../i18n";
import { inLanguage } from "../../shared/lib/format";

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

const resetDay = inLanguage((language) => new Intl.DateTimeFormat(language, { weekday: "long" }));
const resetLater = inLanguage((language) => new Intl.DateTimeFormat(language, { month: "short", day: "numeric" }));

/** When the allowance is full again: its weekday, and its date once a weekday says too little. */
export function resetsOn(balance: AccountBalance): string | undefined {
  const reset = balance.resetsAt ? Date.parse(balance.resetsAt) : NaN;
  if (!Number.isFinite(reset)) return undefined;
  return t("home.resets", { date: (reset - Date.now() < 6 * 86_400_000 ? resetDay() : resetLater()).format(reset) });
}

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
