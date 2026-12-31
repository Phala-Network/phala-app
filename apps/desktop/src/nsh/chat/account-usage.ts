import { formatMoney } from "../../shared/lib/intl";
import type { Account } from "./account-store";
import { t } from "./i18n";

/** What is left to spend, in one number: the share of a plan where one pays, else the money. */
export function whatIsLeft({ plan, balanceUsd }: Account): string | undefined {
  if (plan) return t("account.left", { percent: Math.max(0, 100 - plan.usedPercent) });
  return balanceUsd === undefined ? undefined : formatMoney(balanceUsd);
}
