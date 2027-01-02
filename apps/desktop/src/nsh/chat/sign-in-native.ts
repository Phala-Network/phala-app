// Sign-in in the apps for desktop and phones, in the browser and with keys of the
// chat's own. No key ever comes here: `ext/chat-host/src/account.rs`.
import { type AccountBalance, type AccountLoginDetails, type ConfidentialProfileInput, type DesktopApi, type LoginPresentation, SERVICE_PROVIDERS } from "../../shared/contracts";
import { type Account, type AccountProvider, type AccountService, type Adding, ALL_PROVIDERS, AnswerLost, type Funding, PAGE_GONE, type PayerFacts, type PayerPlace, type Unfinished } from "./account-store";
import type { SealedValues } from "./device-native";
import { planFacts, refreshFacts } from "./payer-facts";
import { choosePayer, payerId, UNKNOWN_PLACE } from "./payer-choice";

/** The app's side of it. */
export type ChatSignIn = Pick<DesktopApi, "pollAccountLogin" | "getAccountBalance" | "openTopUp" | "openApiKeyPage"> & Omit<NonNullable<DesktopApi["chatSignIn"]>, "beginAccountLogin" | "pollAccountLogin"> & {
  beginAccountLogin(profile: ConfidentialProfileInput, adding?: Adding): Promise<LoginPresentation>;
  /** Where the app keeps a sign-in that waits, for a page that went away: goes on with it, if there is one. */
  resume?(): Promise<(LoginPresentation & { provider: AccountProvider; adding?: Adding }) | null>;
  /** Whether this error of it says that a key was made that never came. */
  answerLost(error: unknown): boolean;
  /** Shows the provider's page, where beginning does not do that yet, and takes it away once it is of no use. */
  page?: { open(url: string): Promise<void>; close(): Promise<void> };
};

interface Kept {
  account: Account;
  /** Whose billing page to open for each way to pay, as the provider's addresses name it. */
  billing: Readonly<Record<string, string>>;
}

const PLACE = "chat account";
const ACCOUNT = "account";
const POLL_MS = 1_000;

const pause = () => new Promise<void>((resolve) => setTimeout(resolve, POLL_MS));

function factsOf(provider: AccountProvider, balance: AccountBalance | null, funding: Funding | undefined): PayerFacts {
  if (!balance) return { withoutBilling: true };
  const { balanceUsd, planName, usedPercent, resetsAt, overflowToCredits, subscriptionInactive } = balance;
  return {
    // Phala says only its own part there, and not the Balance that its website shows.
    balance: provider === "phala" || balanceUsd === null ? undefined : { amount: Number(balanceUsd), currency: "USD" },
    withoutBilling: balance.canTopUp === false || undefined,
    plan: planFacts(funding, planName, usedPercent, resetsAt, overflowToCredits, subscriptionInactive),
  };
}

/** `offered` is where a new user can sign in. */
export function nativeSignIn(api: ChatSignIn, files: SealedValues, offered = ALL_PROVIDERS): AccountService {
  let kept: Kept | undefined;
  let cancelling: Promise<void> | undefined;
  /** By the id of the payer. Read from the provider, and never stored. */
  const facts = new Map<string, PayerFacts>();
  const shown = (): Account | undefined => {
    if (!kept) return undefined;
    const { account, billing } = kept;
    return { ...account, payers: account.payers.map((payer) => ({ ...payer, ...facts.get(payer.id), ...!billing[payer.id] && { withoutBilling: true } })) };
  };
  const signedIn = (): Account => {
    const account = shown();
    if (!account) throw new Error("Nobody is signed in.");
    return account;
  };
  /** The keys have changed by now, so it is shown in any case. */
  const save = async (next: Kept) => {
    kept = next;
    try {
      // Without a key store the user signs in again with the next start.
      if ((await files.open(PLACE)).state === "keyMissing") await files.clear(PLACE);
      if ((await files.open(PLACE)).state === "ready") await files.set(PLACE, ACCOUNT, JSON.stringify(kept));
    } catch (failure) {
      console.error(failure);
    }
  };
  const change = async (make: (account: Account) => Partial<Account>): Promise<Account> => {
    if (kept) await save({ ...kept, account: { ...kept.account, ...make(kept.account) } });
    return signedIn();
  };
  const profileOf = (provider: AccountProvider): ConfidentialProfileInput => ({ id: "chat", name: SERVICE_PROVIDERS[provider].label, provider, remoteUrl: SERVICE_PROVIDERS[provider].presetUrl ?? "" });
  /** Waits until the user has approved it, then takes its key into use. */
  const follow = ({ id, userCode }: LoginPresentation, provider: AccountProvider, adding?: Adding): Unfinished["goOn"] => async (signal, choose, showCode) => {
    const profile = profileOf(provider);
    // RedPill's page takes the code from its address and never shows it.
    if (userCode && provider === "phala") showCode(userCode);
    let cancelled: Promise<void> | undefined;
    let answerLost = false;
    const goesOn = () => Boolean(api.resume) && signal.reason === PAGE_GONE;
    // Once: it lasts until a key that is still on its way is there to be ended.
    const cancel = async () => goesOn() ? undefined : (cancelling = cancelled ??= api.cancel(id).catch((error) => { answerLost = api.answerLost(error); console.error(error); }));
    signal.addEventListener("abort", cancel, { once: true });
    try {
      signal.throwIfAborted();
      let details: AccountLoginDetails | null = null;
      try {
        while (!details) {
          await pause();
          signal.throwIfAborted();
          details = await api.pollAccountLogin(id);
        }
      } finally {
        if (!goesOn()) api.page?.close().catch(console.error);
      }
      signal.throwIfAborted();
      const { auth, workspaces } = details;
      if (auth.kind !== "oauth") throw new Error("The sign-in gave no account.");
      const person = { id: `${provider}-${auth.accountId}`, provider, name: auth.accountName ?? profile.name };
      const same = kept?.account.id === person.id ? kept : undefined;
      let payer: PayerPlace;
      let workspaceId: number | undefined;
      if (provider === "redpill") {
        // When adding a payer, missing usage cannot rule out a subscription in another workspace.
        const left = adding ? undefined : await api.getAccountBalance({ kind: "login", id }).catch(() => null);
        const chosen = await choosePayer({ workspaces, hasPlan: left ? left.usedPercent !== null : undefined }, same?.account, choose, adding);
        signal.throwIfAborted();
        if (!chosen) {
          await cancel();
          return undefined;
        }
        payer = { id: chosen.id, workspace: chosen.workspace, funding: chosen.funding };
        workspaceId = Number(chosen.place);
      } else {
        const funding = auth.funding ?? undefined;
        // Phala tells no ID of a workspace, and one without a slug only has a name, which others can have too. So its
        // key goes by the sign-in that made it. No slug has a colon.
        const slug = auth.scope?.workspaceSlug;
        payer = { id: payerId(slug ?? `${UNKNOWN_PLACE}${id}`, funding), workspace: auth.scope?.workspace ?? "", funding, ...!slug && { since: Date.now() } };
      }
      const used = await api.finish({ id, account: person.id, name: auth.accountName ?? undefined, payer: payer.id, profile, workspaceId, funding: provider === "redpill" ? payer.funding : undefined });
      if (!used) return undefined;
      const slug = provider === "phala" ? auth.scope?.workspaceSlug : auth.scope?.organizationSlug;
      const others = same?.account.payers.filter((other) => other.id !== payer.id) ?? [];
      if (!same) facts.clear();
      else facts.delete(payer.id);
      const billing = { ...same?.billing };
      if (slug) billing[payer.id] = slug;
      else delete billing[payer.id];
      await save({ account: { ...person, payers: [...others, payer], paying: payer.id }, billing });
    } catch (error) {
      await cancel();
      if (answerLost || api.answerLost(error)) throw new AnswerLost("Phala made a key that never came here.");
      throw error;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
    return shown();
  };
  return {
    retryRevocations: api.retryRevocations,
    get providers() { return ALL_PROVIDERS.filter((provider) => offered.includes(provider) || provider === kept?.account.provider); },
    async restore() {
      const { state, items } = await files.open(PLACE);
      if (state === "locked") throw new Error("This device does not give its keys now.");
      const saved = items?.find(([key]) => key === ACCOUNT)?.[1];
      if (!saved) return undefined;
      const { account, billing }: Kept = JSON.parse(saved);
      // The keys say what there is, and which one pays.
      const held = await api.payers();
      const payers = account.payers.filter(({ id }) => held.includes(id));
      const paying = payers.find(({ id }) => id === held[0]);
      facts.clear();
      kept = paying && { account: { ...account, payers, paying: paying.id }, billing };
      return shown();
    },
    async signIn(provider, signal, choose, adding, showCode) {
      // The app has one sign-in at a time, and the one before may still leave a key to end.
      await cancelling;
      const login = await api.beginAccountLogin(profileOf(provider), adding);
      const done = follow(login, provider, adding)(signal, choose, showCode ?? (() => {}));
      if (!signal.aborted) api.page?.open(login.url).catch(console.error);
      return done;
    },
    unfinished: api.resume && (async () => {
      const login = await api.resume?.();
      return login ? { provider: login.provider, goOn: follow(login, login.provider, login.adding) } : undefined;
    }),
    payers: {
      async use(id) {
        await api.usePayer(id);
        return change(() => ({ paying: id }));
      },
      async remove(id) {
        await api.removePayer(id);
        facts.delete(id);
        return change(({ payers }) => ({ payers: payers.filter((payer) => payer.id !== id) }));
      },
      end: async (tell) => tell(await api.endKeys()),
      async refresh(notice) {
        if (!kept) return undefined;
        const { provider, payers } = kept.account;
        return refreshFacts(facts, payers, async ({ id, funding }) => factsOf(provider, await api.balance(id), funding), shown, notice);
      },
    },
    async signOut(tell) {
      kept = undefined;
      facts.clear();
      // The keys end also where the file stays.
      const done = await Promise.allSettled([files.clear(PLACE), api.signOut()]);
      // The native side has forgotten them by now.
      if (done[1].status === "fulfilled") tell(done[1].value);
      const failed = done.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
    },
    async openBilling() {
      const place = kept?.billing[kept.account.paying];
      if (kept && place && !facts.get(kept.account.paying)?.withoutBilling) await api.openTopUp(kept.account.provider, place);
    },
    openKeys: (provider) => api.openApiKeyPage(provider),
  };
}
