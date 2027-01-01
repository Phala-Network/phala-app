// Sign-in from a web page: OAuth 2.0 for browser apps, which is the code flow with
// PKCE (RFC 7636). The page goes to the provider and comes back with a code. What
// it gets in the end is a key that the chat service takes. The browser keeps one
// for each way to pay that the user approved.
import { host } from "nsh";
import { API_KEY_PAGES } from "../../shared/contracts";
import { type Account, type AccountProvider, type AccountService, type Adding, ALL_PROVIDERS, type ChoosePayer, type Funding, type KeyLeft, LAST_REPLY, type PayerFacts, type PayerPlace, type TellKeysLeft } from "./account-store";
import { type ChatStorage, NotKept } from "./engine/storage";
import { ChatError } from "./engine/types";
import { planFacts, refreshFacts } from "./payer-facts";
import { choosePayer, payerId } from "./payer-choice";
import { randomBytes, toBase64Url, utf8 } from "./service/bytes";
import type { Credential } from "./service/platform-web";
import { access, issuer, type Secret, tokens, unavailable } from "./short-tokens";
import { keepSelected } from "./tab";

/** One provider's registration of this page, and its addresses. */
interface Registration {
  shortTokens?: boolean;
  client: string;
  /** `private-ai:api-key` at Phala. Its sign-in with a device code has another one. */
  scope: string;
  authorize: string;
  token: string;
  /** Who a token belongs to. With Phala also what it pays with. */
  account: string;
}

export interface SignInConfig {
  /** A bearer and, for a short sign-in, its refresh token. */
  phala: Registration & {
    /** What the key is for: RFC 8707. */
    resource: string;
    /** RFC 7009. */
    revoke: string;
  };
  /** The token is exchanged for keys. */
  redpill: Registration & { key: string; balance: string };
}

/** Kept while the page is away. */
interface Leaving {
  provider: AccountProvider;
  state: string;
  verifier: string;
  adding?: Adding;
}

/** A key, and what it pays with. */
interface Held extends PayerPlace, Secret {
  /** The workspace, as the provider's requests name it. */
  place: string;
  /** When no reply can be using it any more, once it does not pay. */
  until?: number;
  /** RedPill drops a new key that nobody says is kept. */
  unconfirmed?: true;
}

type Person = Pick<Account, "id" | "provider" | "name" | "email">;

interface Kept {
  person: Person;
  held: readonly Held[];
  paying: string;
}

/** A key that is not used any more, until the provider has deleted it. */
interface Dropped extends KeyLeft {
  retry?: boolean;
  key: string;
  /** When no reply can be using it any more. */
  after: number;
  /** The user knows that it could not be ended. */
  told?: true;
}

interface State {
  kept?: Kept;
  dropped: readonly Dropped[];
}

/** Who signed in. The key is made only with `key`. */
interface Made {
  person: Person;
  key(): Promise<Held>;
}

const LEAVING = "chat.sign-in";
/** This browser, for the providers: they replace its key for the same way to pay. No secret. */
const INSTALLATION = "chat.installation";
/** Where the state is in the device's storage. */
const PLACE = ["sign-in", "accounts"] as const;
/** One tab at a time makes a key, and none ends one meanwhile: RedPill gives the key it made before again as long as it works. */
const KEYS = "chat.keys";
/** For ending keys while the user waits. */
const END_TIME = 5_000;
/** For every other answer of a provider. */
const ANSWER_TIME = 15_000;

async function ask(address: string, init: RequestInit): Promise<Response> {
  const response = await fetch(address, { redirect: "error", credentials: "omit", signal: AbortSignal.timeout(ANSWER_TIME), ...init });
  if (!response.ok) throw new Error(`The provider refused (HTTP ${response.status}).`);
  return response;
}

const answer = async (address: string, init: RequestInit): Promise<any> => (await ask(address, init)).json().catch(() => { throw new Error("Invalid provider response."); });

const placesOf = (keys: readonly Dropped[]): KeyLeft[] =>
  keys.filter((key, at) => keys.findIndex(({ provider, account }) => provider === key.provider && account === key.account) === at).map(({ provider, account }) => ({ provider, account }));

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

function installation(): string {
  const known = localStorage.getItem(INSTALLATION);
  if (known) return known;
  const made = crypto.randomUUID();
  localStorage.setItem(INSTALLATION, made);
  return made;
}

/** Both providers name it so. */
const fundingOf = (value: unknown): Funding | undefined => value === "subscription" || value === "credits" ? value : undefined;

/** A number the provider may leave out, or write as text. */
const numberOf = (value: unknown): number | undefined => {
  const number = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) ? number : undefined;
};

/** One that `registered` lacks is not offered. `page` is the page's address. `storage` is this device's sealed one, so that no key lies there in the open. */
export function webSignIn(registered: Partial<SignInConfig>, page: URL, storage: Promise<ChatStorage>): AccountService & { credential: (account: string, rejected?: string) => Promise<Credential> } {
  const at = <P extends AccountProvider>(provider: P): SignInConfig[P] => {
    const registration = registered[provider];
    if (!registration) throw new Error(`There is no sign-in at ${provider} here.`);
    return registration;
  };
  let kept: Kept | undefined;
  /** By the id of the payer. Read from the provider, and never stored. */
  const facts = new Map<string, PayerFacts>();
  const replace = (next?: Kept) => {
    if (next?.person.id !== kept?.person.id) facts.clear();
    else for (const { id, key } of kept?.held ?? []) {
      if (!next?.held.some((other) => other.id === id && other.key === key)) facts.delete(id);
    }
    kept = next;
  };
  const enabled = (provider: AccountProvider) => registered[provider]?.shortTokens === true;
  const issuers = { phala: registered.phala && issuer(registered.phala), redpill: registered.redpill && issuer(registered.redpill) };
  const redirect = `${page.origin}${page.pathname}`;

  // Each read tells of it.
  storage.catch(() => {});
  const read = async (): Promise<State> => {
    const saved = await (await storage.catch((error) => { throw new NotKept(error); })).readBlob(...PLACE);
    if (!saved) return { dropped: [] };
    try { return JSON.parse(saved); }
    catch { throw new SyntaxError("Unreadable sign-in."); }
  };
  const tabs = new BroadcastChannel(LEAVING);
  /** One change at a time over all tabs, each on what the one before left. */
  const change = (make: (state: State) => State): Promise<void> => navigator.locks.request(LEAVING, async () => {
    const { kept: next, dropped } = make(await read().catch((error): State => {
      // What is damaged can never be read again, and must not stand in the way of a new sign-in.
      if (["SyntaxError", "OperationError", "InvalidCharacterError"].includes(error?.name)) return { dropped: [] };
      throw error;
    }));
    await write({ kept: next, dropped });
  });
  const write = async ({ kept: next, dropped }: State, renewing = false) => {
    // A key that a provider gave again is in use.
    const left = dropped.filter(({ key }) => !next?.held.some((held) => held.key === key || held.pair?.refresh === key));
    const device = await storage;
    // Taking it away needs no room, so that signing out works on a full device too.
    if (!next && !left.length) await device.removeBlob(...PLACE);
    else await device.writeBlob(...PLACE, JSON.stringify({ kept: next, dropped: left } satisfies State)).catch((error) => { throw new NotKept(error); });
    const verify = renewing || next?.held.some((held) => held.pair);
    if (verify && JSON.stringify(await read()) !== JSON.stringify({ kept: next, dropped: left })) throw unavailable();
    // Renewing a token preserves the billing read that requested it.
    if (renewing && next?.person.id === kept?.person.id) kept = next;
    else replace(next);
    tabs.postMessage(null);
  };
  /** What the tabs left, in its turn, so that nothing older comes over it. */
  const follow = (): Promise<void> => navigator.locks.request(LEAVING, async () => {
    const { kept: next } = await read();
    replace(next);
  });
  const shown = (): Account | undefined => kept && {
    ...kept.person, paying: kept.paying,
    payers: kept.held.map(({ id, workspace, funding }) => ({ id, workspace, funding, ...facts.get(id) })),
  };
  const signedIn = (): Account => {
    const account = shown();
    if (!account) throw new Error("Nobody is signed in.");
    return account;
  };

  // --- Keys that are not used any more ---
  /** Resolves to whether it has ended. */
  const revoke = async ({ provider, key }: Pick<Dropped, "provider" | "key">): Promise<boolean> => {
    const always = { redirect: "error", credentials: "omit", keepalive: true, signal: AbortSignal.timeout(END_TIME) } as const;
    try {
      const { ok } = await (provider === "phala"
        ? fetch(at("phala").revoke, { ...always, method: "POST", body: new URLSearchParams({ token: key, client_id: at("phala").client }) })
        : fetch(at("redpill").key, { ...always, method: "DELETE", headers: bearer(key) }));
      // Both answer so for one that is gone already too.
      return ok;
    } catch {
      return false;
    }
  };
  /** Failed revocations of short sessions stay sealed, even when nobody is signed in. */
  const retire = async (due: readonly Dropped[], tell: TellKeysLeft, signingOut = false) => {
    if (!due.length) return;
    const ended = new Map(await Promise.all(due.map(async (one) => [one.key, await revoke(one)] as const)));
    tell(placesOf(due.filter(({ key, told }) => !told && !ended.get(key))));
    await change((state) => ({
      ...state, dropped: state.dropped.flatMap((one) => {
        if (!ended.has(one.key)) return [one];
        if (ended.get(one.key) || !one.retry && (signingOut || !state.kept)) return [];
        return [{ ...one, told: true as const }];
      }),
    }));
  };
  /** Those that could not even be written down. */
  const unsaved: Dropped[] = [];
  /** For a key that was made, and then something went wrong. */
  const giveUp = async (provider: AccountProvider, key: string, account?: string) => {
    const one: Dropped = { provider, account, key, after: 0, retry: enabled(provider) || undefined };
    try {
      await change((state) => [...state.kept?.held ?? [], ...state.dropped].some((other) => other.key === key) ? state : { ...state, dropped: [...state.dropped, one] });
    } catch {
      // RedPill's may be one in use, and ends by itself if not: nobody confirms it.
      if (provider === "phala") unsaved.push(one);
    }
  };
  const drop = ({ provider, name }: Person, held: readonly Held[], paying: string): Dropped[] =>
    held.filter((one) => !one.ended).map(({ id, key, until, pair }) => ({ provider, account: name, key: pair?.refresh ?? key, retry: Boolean(pair || enabled(provider)) || undefined, after: id === paying ? Date.now() + LAST_REPLY : until ?? 0 }));
  /** The one that paid until now may still pay for a reply. */
  const resting = (held: readonly Held[], paying: string) => held.map((one) => one.id === paying ? { ...one, until: Date.now() + LAST_REPLY } : one);

  /** Takes a new key into use. The same person keeps the others. */
  const take = async (person: Person, held: Held) => {
    await change(({ kept: before, dropped }) => {
      const same = before?.person.id === person.id;
      const others = same ? before.held.filter(({ id }) => id !== held.id) : [];
      const left = before?.held.filter((one) => !others.includes(one)) ?? [];
      return {
        kept: { person, held: [...resting(others, before?.paying ?? ""), held], paying: held.id },
        dropped: [...dropped, ...before ? drop(before.person, left, before.paying) : []],
      };
    });
    facts.delete(held.id);
  };
  const confirm = async (held: Held) => {
    if (!held.unconfirmed || held.pair) return;
    await ask(`${at("redpill").key}/activate`, { method: "POST", headers: bearer(held.key) });
    await change((state) => ({
      ...state,
      kept: state.kept && { ...state.kept, held: state.kept.held.map((one) => one.key === held.key ? { ...one, unconfirmed: undefined } : one) },
    }));
  };

  // --- What a sign-in gave ---
  const phala = async (token: string, pair?: Secret["pair"]): Promise<Made> => {
    try {
      const data = await answer(at("phala").account, { headers: bearer(token) });
      const { user, workspace } = data;
      const funding = fundingOf(data.funding);
      const held: Held = { id: payerId(workspace.slug, funding), workspace: workspace.name, funding, place: workspace.slug, key: token, pair };
      return { person: { id: `phala-${user.id ?? user.username}`, provider: "phala", name: user.username, email: user.email }, key: async () => held };
    } catch (failure) {
      await giveUp("phala", pair?.refresh ?? token);
      throw failure;
    }
  };
  const redpill = async (token: string, choose: ChoosePayer, adding?: Adding): Promise<Made | undefined> => {
    const { account, balance, key } = at("redpill");
    const [found, money] = await Promise.all([
      answer(account, { headers: bearer(token) }),
      // When adding a payer, missing usage cannot rule out a subscription in another workspace.
      adding ? undefined : answer(balance, { headers: bearer(token) }).catch(() => undefined),
    ]);
    const person: Person = { id: `redpill-${found.user_id}`, provider: "redpill", name: found.user_name };
    const workspaces: { id: number; name: string; is_default: boolean }[] = found.workspaces;
    const same = kept?.person.id === person.id ? { payers: kept.held, paying: kept.paying } : undefined;
    const chosen = await choosePayer({
      workspaces: workspaces.map(({ id, name, is_default }) => ({ id, name, isDefault: is_default })),
      hasPlan: money?.used_percent === undefined ? undefined : numberOf(money.used_percent) !== undefined,
    }, same, choose, adding);
    if (!chosen) return undefined;
    return {
      person,
      async key() {
        const { api_key } = await answer(key, {
          method: "POST", headers: { ...bearer(token), "content-type": "application/json" },
          body: JSON.stringify({ installation_id: installation(), name: "Phala Chat", workspace_id: Number(chosen.place), funding: chosen.funding }),
        });
        return { ...chosen, key: api_key, unconfirmed: true };
      },
    };
  };

  // KEYS excludes a simultaneous issuance or revocation. LEAVING protects the
  // entire read/rotate/write against every other change, including sign-out.
  const credential = async (account: string, rejected?: string, payer?: string): Promise<Credential> => {
    const find = (state?: Kept) => {
      const one = state?.person.id === account ? state.held.find(({ id }) => id === (payer ?? state.paying)) : undefined;
      if (!state || !one) throw new ChatError("unauthorized", "This account is not signed in.");
      return { one, provider: state.person.provider };
    };
    const { one, provider } = find(kept);
    if (!enabled(provider) && !one.pair && !one.ended) return { issuer: provider, token: one.key };
    return navigator.locks.request(KEYS, () => navigator.locks.request(LEAVING, async () => {
      const state = await read();
      const current = state.kept;
      if (!current || current.person.id !== account) throw new ChatError("unauthorized", "This account is not signed in.");
      const { one: latest } = find(current);
      const save = async (next: Secret) => {
        const held = current.held.map((one) => one.key !== latest.key ? one :
          { ...one, pair: undefined, swapping: undefined, retry: undefined, unconfirmed: undefined, ...next });
        await write({ ...state, kept: { ...current, held } }, true);
      };
      const api = issuers[provider];
      if (!api) throw unavailable();
      const token = await access(api, latest, save, rejected);
      if (latest.unconfirmed && token === latest.key && !latest.pair) {
        // A lost exchange must be repeated. Only an explicit legacy answer
        // permits activating a newly issued long-lived secret.
        if (!("legacy" in api) || !api.legacy) throw unavailable();
        await ask(at("redpill").key + "/activate", { method: "POST", headers: bearer(token) });
        await save({ key: token });
      }
      return { issuer: provider, token, renewable: true };
    })).catch((error) => { throw error instanceof ChatError ? error : unavailable(); });
  };

  const refresh = async (notice?: (account: Account | undefined) => void, missingOnly = false) => {
    if (!kept) {
      notice?.(undefined);
      return undefined;
    }
    const { person: { provider, id: account }, held } = kept;
    const payers = missingOnly ? held.filter(({ id }) => !facts.has(id)) : held;
    return refreshFacts(facts, payers, async ({ id, funding, key: saved, pair, ended }) => {
      const rotating = enabled(provider) || pair || ended;
      const key = rotating ? (await credential(account, undefined, id)).token : saved;
      const balance = (token: string) => fetch(provider === "phala" ? at("phala").account : at("redpill").balance, {
        credentials: "omit", redirect: "error", signal: AbortSignal.timeout(ANSWER_TIME), headers: bearer(token),
      });
      let response = await balance(key);
      if (rotating && response.status === 401) response = await balance((await credential(account, key, id)).token);
      if (response.status === 401) return { withoutBilling: true };
      if (response.status === 403) {
        if (provider === "phala") return { withoutBilling: true };
        const denial: { detail?: { error?: unknown }; error?: unknown } = await response.json();
        if ((denial.detail ?? denial).error === "billing_permission_required") return { withoutBilling: true };
      }
      if (!response.ok) throw new Error("Could not read billing details.");
      const data: Record<string, unknown> = await response.json();
      // Phala says only its own part there, and not the Balance that its website shows.
      const amount = provider === "redpill" ? numberOf(data.balance_usd) : undefined;
      return {
        balance: amount === undefined ? undefined : { amount, currency: "USD" },
        withoutBilling: data.can_top_up === false || undefined,
        billingSlug: typeof data.organization_slug === "string" ? data.organization_slug : undefined,
        plan: planFacts(funding, data.plan_name, data.used_percent, data.resets_at, data.overflow_to_credits, data.subscription_inactive),
      };
    }, shown, notice);
  };

  return {
    retryRevocations: enabled("phala") || enabled("redpill"),
    providers: ALL_PROVIDERS.filter((provider) => registered[provider]),
    credential,
    async restore() {
      replace((await read()).kept);
      // Without an answer it is tried again with the next start.
      if (!enabled("redpill")) void Promise.all(kept?.held.map(confirm) ?? []).catch(() => {});
      return shown();
    },
    /** The page came back from the provider: with a code, or without one when the user refused. */
    async comeBack(choose) {
      const left = sessionStorage.getItem(LEAVING);
      const query = page.searchParams;
      const code = query.get("code");
      if (!left || !query.has("state")) return undefined;
      sessionStorage.removeItem(LEAVING);
      await host.call("page.dropQuery");
      const { provider, state, verifier, adding }: Leaving = JSON.parse(left);
      if (!code || query.get("state") !== state) return undefined;
      const { token, client } = at(provider);
      // Once only: a code that comes twice ends the key made for it.
      const started = Date.now();
      const data = await answer(token, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code", code, code_verifier: verifier, client_id: client, redirect_uri: redirect,
          ...provider === "phala" && { resource: at("phala").resource },
        }),
      });
      const pair = provider === "phala" && enabled(provider) && data.refresh_token != null ? tokens(data, started) : undefined;
      const made = await (provider === "phala" ? phala(data.access_token, pair) : redpill(data.access_token, choose, adding));
      if (!made) return undefined;
      const held = await navigator.locks.request(KEYS, async () => {
        const held = await made.key();
        try {
          await take(made.person, held);
        } catch (failure) {
          await giveUp(provider, held.pair?.refresh ?? held.key, made.person.name);
          throw failure;
        }
        return held;
      });
      // Without an answer it is tried again with the next start.
      if (enabled(provider) && !held.pair) await credential(made.person.id).catch(() => {});
      else await confirm(held).catch(() => {});
      return shown();
    },
    async signIn(provider, signal, _choose, adding) {
      const { authorize, client, scope } = at(provider);
      const verifier = toBase64Url(randomBytes(32));
      const state = toBase64Url(randomBytes(16));
      const challenge = toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(verifier))));
      signal.throwIfAborted();
      sessionStorage.setItem(LEAVING, JSON.stringify({ provider, state, verifier, adding } satisfies Leaving));
      const paying = kept?.person.provider === provider ? kept.held.find(({ id }) => id === kept?.paying) : undefined;
      // A suggestion for the provider's page. The user can choose another there.
      const funding = adding ? adding.funding : paying?.funding;
      const suggested = paying && (!adding || adding.funding) ? { workspace: paying.place, ...funding && { funding } } : {};
      const address = new URL(authorize);
      address.search = String(new URLSearchParams({
        response_type: "code", client_id: client, redirect_uri: redirect, scope: provider === "phala" && enabled(provider) ? scope + " offline_access" : scope, state, code_challenge: challenge, code_challenge_method: "S256",
        ...provider === "phala" && { resource: at("phala").resource, installation_id: installation(), ...suggested },
      }));
      keepSelected();
      await host.call("page.go", address.href);
      // The page is on its way out. Whoever cancels stays.
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
    payers: {
      async use(id) {
        await change((state) => {
          if (!state.kept?.held.some((held) => held.id === id) || state.kept.paying === id) return state;
          return { ...state, kept: { ...state.kept, held: resting(state.kept.held, state.kept.paying), paying: id } };
        });
        return signedIn();
      },
      async remove(id) {
        await change((state) => {
          if (!state.kept || state.kept.paying === id) return state;
          const { person, held } = state.kept;
          return { kept: { ...state.kept, held: held.filter((one) => one.id !== id) }, dropped: [...state.dropped, ...drop(person, held.filter((one) => one.id === id), "")] };
        });
        return signedIn();
      },
      end: (tell) => navigator.locks.request(KEYS, { mode: "shared" }, async () => {
        const { dropped } = await read();
        const due = [...dropped.filter(({ after }) => after <= Date.now()), ...unsaved.splice(0)];
        await retire(due, tell).catch(console.error);
      }),
      refresh,
    },
    async signOut(tell) {
      kept = undefined;
      facts.clear();
      const early = unsaved.splice(0);
      let all: readonly Dropped[] = [];
      await change(({ kept: left, dropped }) => {
        all = [...early, ...dropped, ...left ? drop(left.person, left.held, left.paying) : []].map(({ told: _, ...one }) => ({ ...one, after: 0 }));
        return { dropped: all };
        // Without room for that they go at once.
      }).catch(() => change(() => ({ dropped: [] })));
      await navigator.locks.request(KEYS, { mode: "shared" }, async () => {
        // Another tab may have signed in again since.
        const { kept: again } = await read();
        const due = all.filter(({ key }) => !again?.held.some((held) => held.key === key || held.pair?.refresh === key));
        await retire(due, tell, true);
      });
    },
    leave() { kept = undefined; facts.clear(); },
    onChange(notice) {
      // A renewed key needs one read. Ordinary tab messages reuse the figures already here.
      const listen = () => void follow().then(() => refresh(notice, true)).catch(console.error);
      tabs.addEventListener("message", listen);
      return () => tabs.removeEventListener("message", listen);
    },
    async openBilling() {
      if (!kept) return;
      const payer = facts.get(kept.paying);
      if (payer?.withoutBilling) return;
      const phala = kept.person.provider === "phala";
      const slug = phala ? kept.held.find(({ id }) => id === kept?.paying)?.place : payer?.billingSlug;
      const scoped = slug && slug.length <= 255 && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug);
      const address = phala ? "https://cloud.phala.com" : "https://redpill.ai";
      const path = phala ? `/${slug}/billing` : `/orgs/${slug}/credits`;
      window.open(scoped ? address + path : address, "_blank", "noopener");
    },
    async openKeys(provider) { window.open(API_KEY_PAGES[provider], "_blank", "noopener"); },
  };
}
