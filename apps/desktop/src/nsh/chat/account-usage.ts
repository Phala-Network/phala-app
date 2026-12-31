import { formatMoney, formatNearDay } from "../../shared/lib/intl";
import type { Payer, PayerPlace } from "./account-store";
import { t } from "./i18n";

const money = ({ balance }: Payer) => balance && formatMoney(balance.amount);

/** What is left to spend, in one number: the share of a plan where one pays, else the money. */
export function whatIsLeft(payer: Payer): string | undefined {
  if (payer.funding !== "subscription") return money(payer);
  const used = payer.plan?.usedPercent;
  return used === undefined ? undefined : t("account.left", { percent: Math.max(0, 100 - used) });
}

/** What pays there, before the provider has said more. */
export const fundingLabel = ({ funding }: PayerPlace) => funding === "subscription" ? t("payer.planNameless") : t("payer.balance");

/** What pays and what is left of it. What is not known is left out. */
export function aboutPayer(payer: Payer): string {
  const { funding, plan } = payer;
  const amount = money(payer);
  if (funding !== "subscription") return amount ? t("payer.balanceOf", { amount }) : funding ? fundingLabel(payer) : "";
  return [
    plan?.name ? t("payer.plan", { name: plan.name }) : fundingLabel(payer),
    ...plan?.usedPercent === undefined ? [] : [t("payer.used", { percent: plan.usedPercent })],
    ...plan?.resetsAt ? [t("payer.resets", { day: formatNearDay(plan.resetsAt.getTime()) })] : [],
  ].join(" · ");
}

/** The plan pays, and nothing is left of it. */
export const isUsedUp = ({ funding, plan }: Payer) => funding === "subscription" && (plan?.usedPercent ?? 0) >= 100 && !plan?.overflows;

export function usedUpText({ plan }: Payer): string {
  return plan?.resetsAt ? t("payer.usedUpUntil", { day: formatNearDay(plan.resetsAt.getTime()) }) : t("payer.usedUp");
}

/** Asks before anything is paid from the balance: with the money, if it is known. */
export function useBalanceText(payer: Payer): string {
  const amount = money(payer);
  return amount ? t("payer.useBalanceOf", { amount }) : t("payer.useBalance");
}
