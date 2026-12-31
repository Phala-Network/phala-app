// Sign-in from a web page: OAuth 2.0 for browser apps, which is the code flow with
// PKCE (RFC 7636). The page goes to the provider and comes back with a code. What
// it gets in the end is a key that the chat service takes. The browser keeps one
// for each way to pay that the user approved.
import { host } from "nsh";
import { type Account, type AccountProvider, type AccountService, type Adding, type ChoosePayer, type Funding, type PayerFacts, type PayerPlace } from "./account-store";
import type { ChatStorage } from "./engine/storage";
import { ChatError } from "./engine/types";
import { randomBytes, toBase64Url, utf8 } from "./service/bytes";
import type { Credential } from "./service/platform-web";

/** One provider's registration of this page, and its addresses. */
interface Registration {
  client: string;
  scope: string;
  authorize: string;
  token: string;
  /** Who a token belongs to. With Phala also what it pays with. */
  account: string;
}

export interface SignInConfig {
  /** The token is the key. */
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
interface Held extends PayerPlace {
  /** The workspace, as the provider's requests name it. */
  place: string;
  key: string;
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
interface Dropped {
  provider: AccountProvider;
  key: string;
  /** When no reply can be using it any more. */
  after: number;
}

interface State {
  kept?: Kept;
  dropped: readonly Dropped[];
}

const LEAVING = "chat.sign-in";
/** This browser, for the providers: they replace its key for the same way to pay. No secret. */
const INSTALLATION = "chat.installation";
/** Where the state is in the device's storage. */
const PLACE = ["sign-in", "accounts"] as const;
/** Longer than any reply takes: SPEC.md in services/chat. */
const LAST_REPLY = 31 * 60_000;
const SIGN_OUT_TRIES = 3;

async function ask(address: string, init: RequestInit): Promise<Response> {
  const response = await fetch(address, { credentials: "omit", ...init });
  if (!response.ok) throw new Error(`The provider refused (HTTP ${response.status}).`);
  return response;
}

const answer = async (address: string, init: RequestInit): Promise<any> => (await ask(address, init)).json();

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const idOf = (place: string, funding?: Funding) => `${place}/${funding ?? ""}`;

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

function factsOf(funding: Funding | undefined, balance: unknown, data: Record<string, unknown>): PayerFacts {
  const amount = numberOf(balance);
  const resets = typeof data.resets_at === "string" ? new Date(data.resets_at) : undefined;
  return {
    balance: amount === undefined ? undefined : { amount, currency: "USD" },
    plan: funding !== "subscription" ? undefined : {
      name: typeof data.plan_name === "string" ? data.plan_name : undefined,
      usedPercent: numberOf(data.used_percent),
      resetsAt: resets && !Number.isNaN(resets.getTime()) ? resets : undefined,
      overflows: data.overflow_to_credits === true || undefined,
    },
  };
}

/** `page` is the page's address. `storage` is this device's sealed one, so that no key lies there in the open. */
export function webSignIn(config: SignInConfig, page: URL, storage: Promise<ChatStorage>): AccountService & { credential: (account: string) => Credential } {
  let kept: Kept | undefined;
  /** By the id of the payer. Read from the provider, and never stored. */
  const facts = new Map<string, PayerFacts>();
  const redirect = `${page.origin}${page.pathname}`;

  const read = async (): Promise<State> => {
    const saved = await (await storage).readBlob(...PLACE);
    return saved ? JSON.parse(saved) : { dropped: [] };
  };
  /** One change at a time over all tabs, each on what the one before left. */
  const change = (make: (state: State) => State): Promise<void> => navigator.locks.request(LEAVING, async () => {
    const next = make(await read());
    await (await storage).writeBlob(...PLACE, JSON.stringify(next));
    kept = next.kept;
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
  const revoke = async ({ provider, key }: Pick<Dropped, "provider" | "key">): Promise<void> => {
    const response = await (provider === "phala"
      ? fetch(config.phala.revoke, { method: "POST", credentials: "omit", keepalive: true, body: new URLSearchParams({ token: key, client_id: config.phala.client }) })
      : fetch(config.redpill.key, { method: "DELETE", credentials: "omit", keepalive: true, headers: bearer(key) }));
    // One that the provider does not know any more is gone.
    if (!response.ok && response.status !== 401 && response.status !== 404) throw new Error(`The key was not deleted (HTTP ${response.status}).`);
  };
  /** Ends those whose time has come. What fails is tried again with the next start. */
  const sweep = async () => {
    const { dropped } = await read();
    const due = dropped.filter(({ after }) => after <= Date.now());
    const ended = new Set((await Promise.all(due.map((one) => revoke(one).then(() => one.key, () => undefined)))).filter((key) => key !== undefined));
    if (ended.size) await change((state) => ({ ...state, dropped: state.dropped.filter(({ key }) => !ended.has(key)) }));
  };
  const sweepLater = () => void setTimeout(() => void sweep().catch(console.error), LAST_REPLY + 1_000);
  const drop = (provider: AccountProvider, held: readonly Held[]): Dropped[] => held.map(({ key }) => ({ provider, key, after: Date.now() + LAST_REPLY }));

  /** Takes a new key into use. The same person keeps the others. */
  const take = async (person: Person, held: Held) => {
    await change(({ kept: before, dropped }) => {
      const same = before?.person.id === person.id;
      const others = same ? before.held.filter(({ id }) => id !== held.id) : [];
      const left = before?.held.filter((one) => !others.includes(one)) ?? [];
      return {
        kept: { person, held: [...others, held], paying: held.id },
        dropped: [...dropped, ...before ? drop(before.person.provider, left) : []],
      };
    });
    facts.delete(held.id);
    sweepLater();
  };
  const confirm = async (held: Held) => {
    if (!held.unconfirmed) return;
    await ask(`${config.redpill.key}/activate`, { method: "POST", headers: bearer(held.key) });
    await change((state) => ({
      ...state,
      kept: state.kept && { ...state.kept, held: state.kept.held.map((one) => one.key === held.key ? { ...one, unconfirmed: undefined } : one) },
    }));
  };

  // --- What a sign-in gave ---
  const phala = async (token: string): Promise<{ person: Person; held: Held }> => {
    const data = await answer(config.phala.account, { headers: bearer(token) });
    const { user, workspace } = data;
    const funding = fundingOf(data.funding);
    return {
      person: { id: `phala-${user.id ?? user.username}`, provider: "phala", name: user.username, email: user.email },
      held: { id: idOf(workspace.slug, funding), workspace: workspace.name, funding, place: workspace.slug, key: token },
    };
  };
  const redpill = async (token: string, choose: ChoosePayer, adding?: Adding): Promise<{ person: Person; held: Held } | undefined> => {
    const { account, balance, key } = config.redpill;
    const [found, money] = await Promise.all([answer(account, { headers: bearer(token) }), answer(balance, { headers: bearer(token) }).catch(() => ({}))]);
    const person: Person = { id: `redpill-${found.user_id}`, provider: "redpill", name: found.user_name };
    const workspaces: { id: number; name: string; is_default: boolean }[] = found.workspaces;
    // Only who has a plan is told how much of it is used. It pays in every workspace.
    const fundings: readonly Funding[] = numberOf(money.used_percent) === undefined ? ["credits"] : ["subscription", "credits"];
    const all = [...workspaces].sort((one, other) => Number(other.is_default) - Number(one.is_default))
      .flatMap(({ id, name }) => fundings.map((funding) => ({ id: idOf(String(id), funding), workspace: name, funding, place: String(id) })));
    if (!all.length) throw new Error("This account has no workspace.");
    const same = kept?.person.id === person.id ? kept : undefined;
    const paying = same?.held.find(({ id }) => id === same.paying);
    // Signing in again is for what paid before. A replaced key would end a reply that runs, so what is held is not offered.
    const wanted = paying && (adding ? adding.funding && idOf(paying.place, adding.funding) : paying.id);
    const options = same && adding ? all.filter(({ id }) => !same.held.some((held) => held.id === id)) : all;
    const only = options.length === 1 && !(same && adding) ? options[0]?.id : undefined;
    const picked = options.find(({ id }) => id === wanted)?.id ?? only ?? await choose(options);
    const chosen = options.find(({ id }) => id === picked);
    if (!chosen) return undefined;
    const { api_key } = await answer(key, {
      method: "POST", headers: { ...bearer(token), "content-type": "application/json" },
      body: JSON.stringify({ installation_id: installation(), name: "Phala Chat", workspace_id: Number(chosen.place), funding: chosen.funding }),
    });
    return { person, held: { ...chosen, key: api_key, unconfirmed: true } };
  };

  return {
    credential(account) {
      const held = kept?.person.id === account ? kept.held.find(({ id }) => id === kept?.paying) : undefined;
      if (!kept || !held) throw new ChatError("unauthorized", "This account is not signed in.");
      return { issuer: kept.person.provider, token: held.key };
    },
    async restore() {
      ({ kept } = await read());
      // Without an answer both are tried again with the next start.
      void Promise.all([...kept?.held.map(confirm) ?? [], sweep()]).catch(() => {});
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
      const { token, client } = config[provider];
      // Once only: a code that comes twice ends the key made for it.
      const { access_token } = await answer(token, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code", code, code_verifier: verifier, client_id: client, redirect_uri: redirect,
          ...provider === "phala" && { resource: config.phala.resource },
        }),
      });
      const made = await (provider === "phala" ? phala(access_token) : redpill(access_token, choose, adding));
      if (!made) return undefined;
      await take(made.person, made.held);
      // Without an answer it is tried again with the next start.
      await confirm(made.held).catch(() => {});
      return shown();
    },
    async signIn(provider, signal, _choose, adding) {
      const { authorize, client, scope } = config[provider];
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
        response_type: "code", client_id: client, redirect_uri: redirect, scope, state, code_challenge: challenge, code_challenge_method: "S256",
        ...provider === "phala" && { resource: config.phala.resource, installation_id: installation(), ...suggested },
      }));
      await host.call("page.go", address.href);
      // The page is on its way out. Whoever cancels stays.
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
    payers: {
      async use(id) {
        await change((state) => state.kept?.held.some((held) => held.id === id) ? { ...state, kept: { ...state.kept, paying: id } } : state);
        return signedIn();
      },
      async remove(id) {
        await change((state) => {
          if (!state.kept || state.kept.paying === id) return state;
          const { person, held } = state.kept;
          return { kept: { ...state.kept, held: held.filter((one) => one.id !== id) }, dropped: [...state.dropped, ...drop(person.provider, held.filter((one) => one.id === id))] };
        });
        sweepLater();
        return signedIn();
      },
      async refresh() {
        // Another tab may have added, removed or chosen one.
        const person = kept?.person.id;
        const { kept: now } = await read();
        if (!now || now.person.id !== person || kept?.person.id !== person) return undefined;
        kept = now;
        const { provider } = now.person;
        await Promise.all(now.held.map(async ({ id, key, funding }) => {
          try {
            const data = await answer(provider === "phala" ? config.phala.account : config.redpill.balance, { headers: bearer(key) });
            facts.set(id, factsOf(funding, provider === "phala" ? data.credits?.balance : data.balance_usd, data));
          } catch {
            // Old numbers are worse than none.
            facts.delete(id);
          }
        }));
        return shown();
      },
    },
    async signOut() {
      const { kept: left, dropped } = await read();
      kept = undefined;
      facts.clear();
      await change(() => ({ dropped: [] }));
      const all = [...dropped, ...left ? drop(left.person.provider, left.held) : []];
      // The user is out in any case, and may close the page. A key that stays can be deleted at the provider.
      for (const one of all) void (async () => {
        for (let tries = 1; tries <= SIGN_OUT_TRIES; tries++) if (await revoke(one).then(() => true, () => false)) return;
      })();
    },
    leave() { kept = undefined; facts.clear(); },
    async openBilling() {
      window.open(kept?.person.provider === "phala" ? "https://cloud.phala.com" : "https://redpill.ai", "_blank", "noopener");
    },
  };
}
