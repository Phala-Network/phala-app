// Which way to pay a sign-in is for, where the provider's page does not ask: RedPill's.
import type { Account, Adding, ChoosePayer, Funding, PayerPlace } from "./account-store";

export const payerId = (place: string, funding?: Funding) => `${place}/${funding ?? ""}`;

export interface Choice extends PayerPlace {
  /** The workspace, as the provider names it. */
  place: string;
  funding: Funding;
}

/** `before` is what this device has of the same person. Nothing comes back when the user chose nothing. */
export async function choosePayer(
  { workspaces, hasPlan }: { workspaces: readonly { id: number; name: string; isDefault: boolean }[]; /** It pays in every workspace. */ hasPlan: boolean },
  before: Pick<Account, "payers" | "paying"> | undefined, choose: ChoosePayer, adding?: Adding,
): Promise<Choice | undefined> {
  const fundings: readonly Funding[] = hasPlan ? ["subscription", "credits"] : ["credits"];
  const all = [...workspaces].sort((one, other) => Number(other.isDefault) - Number(one.isDefault))
    .flatMap(({ id, name }) => fundings.map((funding): Choice => ({ id: payerId(String(id), funding), workspace: name, funding, place: String(id) })));
  if (!all.length) throw new Error("This account has no workspace.");
  // Signing in again is for what paid before. A new key for what is held would end a reply that runs, so it is not offered.
  const place = before?.paying.split("/")[0] ?? "";
  const wanted = before && (adding ? adding.funding && payerId(place, adding.funding) : before.paying);
  const options = before && adding ? all.filter(({ id }) => !before.payers.some((payer) => payer.id === id)) : all;
  const only = options.length === 1 && !(before && adding) ? options[0]?.id : undefined;
  const picked = options.find(({ id }) => id === wanted)?.id ?? only ?? await choose(options.map(({ id, workspace, funding }) => ({ id, workspace, funding })));
  return options.find(({ id }) => id === picked);
}
