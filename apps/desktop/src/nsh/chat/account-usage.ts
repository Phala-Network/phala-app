import { formatMoney, formatNearDay, formatTimestamp } from "../../shared/lib/intl";
import type { Payer, PayerPlace } from "./account-store";
import { t } from "./i18n";

const money = ({ balance }: Payer) => balance && formatMoney(balance.amount);

/** What is left to spend, in one number: the share of a plan, or the money. Nothing where it is not known which of them pays. */
export function whatIsLeft(payer: Payer): string | undefined {
  if (!payer.funding) return undefined;
  if (payer.funding === "credits") return money(payer);
  const used = payer.plan?.usedPercent;
  return used === undefined ? undefined : t("account.left", { percent: Math.max(0, 100 - used) });
}

/** What pays, in a word or two: the plan by its name, or whose balance it is. Empty where neither is known. */
export const planOrPlace = ({ funding, plan, workspace }: Payer) => (funding === "subscription" && plan?.name) || workspace;

/** What pays there, before the provider has said more. Empty where that is not known. */
export const fundingLabel = ({ funding }: PayerPlace) => funding ? t(funding === "subscription" ? "payer.planNameless" : "payer.balance") : "";

const planOrBalance = (payer: Payer) => payer.funding === "subscription" && payer.plan?.name ? t("payer.plan", { name: payer.plan.name }) : fundingLabel(payer);

/** Tells it from the others: a workspace can have a plan and a balance, and where it has only a name, another one can have that, too. */
export const payerName = (payer: Payer) => [payer.workspace, planOrBalance(payer), payer.since && t("payer.since", { time: formatTimestamp(payer.since, true) })].filter(Boolean).join(" · ");

/** What is left of it, or was used. Empty where that is not known. */
export function payerState(payer: Payer): string {
  const { funding, plan } = payer;
  if (funding !== "subscription") return funding && money(payer) || "";
  return [
    ...plan?.usedPercent === undefined ? [] : [t("payer.used", { percent: plan.usedPercent })],
    ...plan?.resetsAt ? [t("payer.resets", { day: formatNearDay(plan.resetsAt.getTime()) })] : [],
  ].join(" · ");
}

/** What pays and what is left of it. What is not known is left out. */
export function aboutPayer(payer: Payer): string {
  const amount = money(payer);
  if (payer.funding !== "subscription") return payer.funding && amount ? t("payer.balanceOf", { amount }) : fundingLabel(payer);
  return [planOrBalance(payer), payerState(payer)].filter(Boolean).join(" · ");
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
