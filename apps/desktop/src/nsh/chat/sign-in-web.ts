// Sign-in from a web page: OAuth 2.0 for browser apps, which is the code flow with
// PKCE (RFC 7636). The page goes to the provider and comes back with a code. What
// it gets in the end is the key that the chat service takes.
import { host } from "nsh";
import type { Account, AccountProvider, AccountService } from "./account-store";
import type { ChatStorage } from "./engine/storage";
import { randomBytes, toBase64Url, utf8 } from "./service/bytes";
import type { Credential } from "./service/platform-web";

/** One provider's registration of this page, and its addresses. */
export interface Registration {
  client: string;
  scope: string;
  authorize: string;
  token: string;
  /** Who the token belongs to. */
  account: string;
  /** RedPill exchanges the token for a key. Phala's token is the key. */
  key?: string;
}

export type SignInConfig = Readonly<Record<AccountProvider, Registration>>;

/** Kept while the page is away. */
interface Leaving {
  provider: AccountProvider;
  state: string;
  verifier: string;
}

interface Kept {
  account: Account;
  key: string;
  /** RedPill drops a new key that nobody says is kept. */
  unconfirmed?: true;
}

const LEAVING = "chat.sign-in";
/** Where the kept account is in the device's storage. */
const PLACE = ["sign-in", "account"] as const;

async function ask(address: string, init: RequestInit): Promise<Response> {
  const response = await fetch(address, { credentials: "omit", ...init });
  if (!response.ok) throw new Error(`The sign-in was refused (HTTP ${response.status}).`);
  return response;
}

const answer = async (address: string, init: RequestInit): Promise<any> => (await ask(address, init)).json();

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

async function phala({ account }: Registration, token: string): Promise<Kept> {
  const { user, workspace } = await answer(account, { headers: bearer(token) });
  return {
    key: token,
    account: {
      id: `phala-${user.id ?? user.username}`, provider: "phala", name: user.username, email: user.email,
      workspaces: [{ id: workspace.slug, name: workspace.name }], workspaceId: workspace.slug,
    },
  };
}

async function redpill({ account, key }: Registration, token: string): Promise<Kept> {
  const found = await answer(account, { headers: bearer(token) });
  const workspaces: { id: number; name: string; is_default: boolean }[] = found.workspaces;
  const workspace = workspaces.find(({ is_default }) => is_default) ?? workspaces[0];
  if (!workspace || !key) throw new Error("This account has no workspace.");
  const { api_key } = await answer(key, {
    method: "POST", headers: { ...bearer(token), "content-type": "application/json" },
    body: JSON.stringify({ installation_id: crypto.randomUUID(), name: "Phala Chat", workspace_id: workspace.id }),
  });
  return {
    key: api_key, unconfirmed: true,
    account: {
      id: `redpill-${found.user_id}`, provider: "redpill", name: found.user_name,
      // A key is for one workspace. Another one takes another sign-in.
      workspaces: [{ id: String(workspace.id), name: workspace.name }], workspaceId: String(workspace.id),
    },
  };
}

/** `page` is the page's address. `storage` is this device's sealed one, so that no key lies there in the open. */
export function webSignIn(config: SignInConfig, page: URL, storage: Promise<ChatStorage>): AccountService & { credential: () => Credential } {
  let kept: Kept | undefined;
  const redirect = `${page.origin}${page.pathname}`;

  /** The page came back from the provider: with a code, or without one when the user refused. */
  const comeBack = async (): Promise<Kept | undefined> => {
    const left = sessionStorage.getItem(LEAVING);
    const query = page.searchParams;
    const code = query.get("code");
    if (!left || !query.has("state")) return undefined;
    sessionStorage.removeItem(LEAVING);
    await host.call("page.dropQuery");
    const { provider, state, verifier }: Leaving = JSON.parse(left);
    if (!code || query.get("state") !== state) return undefined;
    const registration = config[provider];
    const { access_token } = await answer(registration.token, {
      method: "POST",
      body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: registration.client, redirect_uri: redirect }),
    });
    return (provider === "phala" ? phala : redpill)(registration, access_token);
  };
  const keep = async (next: Kept) => {
    kept = next;
    const device = await storage;
    await device.remove(PLACE[0]);
    await device.writeBlob(...PLACE, JSON.stringify(next));
  };
  const confirm = async ({ unconfirmed, ...confirmed }: Kept) => {
    const { key } = config[confirmed.account.provider];
    if (!unconfirmed || !key) return;
    await ask(`${key}/activate`, { method: "POST", headers: bearer(confirmed.key) });
    await keep(confirmed);
  };

  return {
    credential() {
      if (!kept) throw new Error("Nobody is signed in.");
      return { issuer: kept.account.provider, token: kept.key };
    },
    async restore() {
      const back = await comeBack();
      if (back) await keep(back);
      else {
        const saved = await (await storage).readBlob(...PLACE);
        kept = saved ? JSON.parse(saved) : undefined;
      }
      // Without an answer it is tried again with the next start.
      if (kept) await confirm(kept).catch(() => {});
      return kept?.account;
    },
    async signIn(provider, signal) {
      const { authorize, client, scope } = config[provider];
      const verifier = toBase64Url(randomBytes(32));
      const state = toBase64Url(randomBytes(16));
      const challenge = toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(verifier))));
      signal.throwIfAborted();
      sessionStorage.setItem(LEAVING, JSON.stringify({ provider, state, verifier } satisfies Leaving));
      const address = new URL(authorize);
      address.search = String(new URLSearchParams({
        response_type: "code", client_id: client, redirect_uri: redirect, scope, state, code_challenge: challenge, code_challenge_method: "S256",
      }));
      await host.call("page.go", address.href);
      // The page is on its way out. Whoever cancels stays.
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
    async signOut() {
      const left = kept;
      await (await storage).remove(PLACE[0]);
      kept = undefined;
      const { key } = left ? config[left.account.provider] : {};
      // The user is out in any case. A key that stays can be deleted at the provider.
      if (left && key) await ask(key, { method: "DELETE", headers: bearer(left.key) }).catch(() => {});
    },
    async useWorkspace() {
      throw new Error("Sign in again to use another workspace.");
    },
    async openBilling() {
      window.open(kept?.account.provider === "phala" ? "https://cloud.phala.com" : "https://redpill.ai", "_blank", "noopener");
    },
  };
}
