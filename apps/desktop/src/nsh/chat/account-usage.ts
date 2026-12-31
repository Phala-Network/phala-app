// What an account has left to spend, for its menu.
import { formatMoney } from "../../shared/lib/intl";
import type { Account } from "./account-store";
import { t } from "./i18n";

export interface AccountUsage {
  /** The share of a plan that is left, 0 to 100. */
  left?: number;
  fact: string;
  /** What the fact belongs to: the plan and when it is full again, or a balance. */
  note: string;
}

/** A plan where it pays, else the money. */
export function accountUsage({ plan, balanceUsd }: Account): AccountUsage | undefined {
  if (plan) {
    const left = Math.max(0, 100 - plan.usedPercent);
    return { left, fact: t("account.left", { percent: left }), note: t("account.planResets", { plan: plan.name, date: plan.resets }) };
  }
  return balanceUsd === undefined ? undefined : { fact: formatMoney(balanceUsd), note: t("account.credit") };
}
