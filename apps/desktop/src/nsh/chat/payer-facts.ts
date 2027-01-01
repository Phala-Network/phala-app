import type { Account, Funding, PayerFacts, PayerPlace } from "./account-store";

/** The providers report a window's usage, not whether this person owns a plan. */
export function planFacts(funding: Funding | undefined, name: unknown, used: unknown, reset: unknown, overflow: unknown, inactive: unknown): PayerFacts["plan"] {
  if (funding !== "subscription") return undefined;
  const plan = { name: typeof name === "string" && name.trim() ? name : undefined };
  if (inactive === true) return { ...plan, inactive: true };
  const resetsAt = typeof reset === "string" ? new Date(reset) : undefined;
  return {
    ...plan,
    usedPercent: typeof used === "number" && Number.isInteger(used) && used >= 0 && used <= 100 ? used : undefined,
    resetsAt: resetsAt && Number.isFinite(resetsAt.getTime()) ? resetsAt : undefined,
    overflows: overflow === true || undefined,
  };
}

/** Each read owns its entry until a newer read, a change of key or a change of account replaces it. */
export async function refreshFacts<T extends PayerPlace>(
  facts: Map<string, PayerFacts>, payers: readonly T[], read: (payer: T) => Promise<PayerFacts>,
  shown: () => Account | undefined, notice?: (account: Account | undefined) => void,
) {
  const pending = payers.map(async (payer) => {
    const { id } = payer;
    const reading = { ...facts.get(id), reading: true };
    facts.set(id, reading);
    const next = await read(payer).catch(() => ({ failed: true, withoutBilling: reading.withoutBilling, billingSlug: reading.billingSlug }));
    if (facts.get(id) !== reading) return;
    facts.set(id, next);
    notice?.(shown());
  });
  notice?.(shown());
  await Promise.all(pending);
  return shown();
}
