// The two issuer contracts. A session belongs to one payer, never to a chat.
import { ChatError } from "./engine/types";
import type { SignInConfig } from "./sign-in-web";

interface Pair {
  access: string;
  refresh: string;
  received: number;
  expires: number;
}

export interface Secret {
  key: string;
  pair?: Pair;
  swapping?: boolean;
  ended?: boolean;
  retry?: { at: number; delay: number; disabled: boolean };
}

const enough = (pair: Pair) => {
  const now = Date.now();
  return now >= pair.received && pair.expires - now >= 31 * 60_000;
};

export function tokens(data: Record<string, unknown>, started: number): Pair {
  const { access_token, refresh_token, expires_in, token_type } = data;
  if (typeof access_token !== "string" || !access_token || typeof refresh_token !== "string" || !refresh_token ||
      typeof token_type !== "string" || token_type.toLowerCase() !== "bearer" ||
      typeof expires_in !== "number" || !Number.isInteger(expires_in) || expires_in <= 0 || expires_in > 3600) throw unavailable();
  return { access: access_token, refresh: refresh_token, received: started, expires: started + expires_in * 1000 };
}

export const unavailable = () => new ChatError("renewal", "Could not renew your sign-in. Try again later.");
const expired = () => new ChatError("unauthorized", "Sign in again.");
const blocked = (disabled: boolean) => disabled ? new ChatError("deviceDisabled", "This device was disabled in the dashboard.") : unavailable();

class Legacy extends Error {}

class Refusal {
  ended: boolean;
  disabled: boolean;
  wait: number;
  stale: boolean;
  constructor(ended: boolean, disabled: boolean, wait: number, stale = false) {
    this.ended = ended; this.disabled = disabled; this.wait = wait; this.stale = stale;
  }
}

async function post(url: string, init: RequestInit, cloud: boolean, activate = false) {
  const started = Date.now();
  const reply = await fetch(url, {
    method: "POST", redirect: "error", credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(15_000), ...init,
  });
  if (activate && reply.status === 204) return;
  const body = await reply.json().catch(() => undefined);
  if (reply.status === 200 && !activate) return tokens(body, started);
  const code = cloud ? body?.error : body?.detail?.error;
  const header = reply.headers.get("Retry-After");
  const wait = header && /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header ?? "") - Date.now();
  if (cloud && reply.status === 400 && code === "unsupported_grant_type" || !cloud && reply.status === 404 && code === "not_available") throw new Legacy();
  throw new Refusal(activate ? false : cloud ? reply.status === 400 && code === "invalid_grant" : reply.status === 401 && code === "sign_in_required",
    reply.status === 403 && code === "device_disabled", Number.isFinite(wait) ? wait : 0, reply.status === 401 && code === "device_unavailable");
}

export function issuer(config: SignInConfig[keyof SignInConfig]) {
  let legacy = false;
  const exchange = (swap: (key: string) => Promise<Pair | undefined>) => async (key: string) => {
    if (legacy) return;
    try { return await swap(key); } catch (error) {
      if (error instanceof Legacy) legacy = true;
      // A failed exchange leaves the key in use.
      return;
    }
  };
  if ("revoke" in config) {
    const form = (fields: Record<string, string>) => post(config.token, { body: new URLSearchParams({ client_id: config.client, ...fields }) }, true);
    return {
      exchange: exchange((subject_token) => form({ grant_type: "urn:ietf:params:oauth:grant-type:token-exchange", subject_token,
        subject_token_type: "urn:ietf:params:oauth:token-type:access_token" })),
      renew: (refresh_token: string) => form({ grant_type: "refresh_token", refresh_token }),
    };
  }
  const bearer = (key: string) => ({ headers: { authorization: `Bearer ${key}` } });
  return {
    get legacy() { return legacy; },
    exchange: exchange((key) => post(config.key + "/exchange", bearer(key), false)),
    renew: (refresh_token: string) => post(config.key + "/refresh", { headers: { "content-type": "application/json" }, body: JSON.stringify({ refresh_token }) }, false),
    activate: (access: string) => post(config.key + "/activate", bearer(access), false, true),
  };
}

/** Caller holds the device lock. Every save commits one sealed blob and reads it back.
 * During a swap key is the old secret. From the first Cloud renewal attempt only pair can be used. */
export async function access(api: ReturnType<typeof issuer>, stored: Secret, save: (next: Secret) => Promise<void>, rejected?: string): Promise<string> {
  let { key, pair, swapping, retry } = stored;
  if (stored.ended) throw expired();
  if (retry && retry.at > Date.now()) throw blocked(retry.disabled);
  if (!pair) {
    pair = await api.exchange(key);
    if (!pair) return key;
    swapping = true;
    await save({ key, pair, swapping });
  }
  if (!swapping && !retry && enough(pair) && rejected !== pair.access) return pair.access;
  try {
    if (swapping && api.activate) {
      try {
        await api.activate(pair.access);
      } catch (error) {
        if (!(error instanceof Refusal && error.stale)) throw error;
        // An activation answer may have been lost before a long sleep.
        const renewed = await api.renew(pair.refresh);
        if (!renewed) throw unavailable();
        pair = renewed;
        await save({ key, pair, swapping });
        await api.activate(pair.access);
      }
    } else {
      const renewed = await api.renew(pair.refresh);
      if (!renewed) throw unavailable();
      pair = renewed;
    }
  } catch (error) {
    const refusal = error instanceof Refusal ? error : undefined;
    if (refusal?.ended) {
      if (swapping && api.activate) {
        // A later RedPill exchange may have replaced these unactivated tokens.
        await save({ key });
        return key;
      }
      await save({ key: "", ended: true });
      throw expired();
    }
    const delay = Math.max(Math.min((retry?.delay ?? 500) * 2, 60_000), refusal?.wait ?? 0);
    const disabled = Boolean(refusal?.disabled);
    await save({ key, pair, swapping, retry: { at: Date.now() + delay, delay, disabled } });
    throw blocked(disabled);
  }
  // Keep the old key until the proof and the new pair have both survived a read.
  if (swapping) await save({ key, pair, swapping });
  await save({ key: pair.access, pair });
  if (!enough(pair)) throw unavailable();
  return pair.access;
}
