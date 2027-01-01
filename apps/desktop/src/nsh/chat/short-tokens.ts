// The two issuer contracts. A session belongs to one payer, never to a chat.
import { ChatError } from "./engine/types";
import type { SignInConfig } from "./sign-in-web";

interface Pair {
  access: string;
  refresh: string;
  received: number;
  expires: number;
}

interface Pause {
  at: number;
  delay: number;
}

export interface Secret {
  key: string;
  pair?: Pair;
  swapping?: boolean;
  ended?: boolean;
  retry?: Pause & { disabled: boolean; network?: boolean; rejected?: boolean };
}

const live = (pair: Pair, now: number) => pair.received <= now && now < pair.expires;
// At the end of a session the issuer cannot give us a full run's lifetime.
const enough = (pair: Pair, now: number) => live(pair, now) &&
  (pair.expires - pair.received <= 31 * 60_000 || pair.expires - now >= 31 * 60_000);

export function tokens(data: Record<string, unknown>, started: number): Pair {
  const { access_token, refresh_token, expires_in, token_type } = data;
  if (typeof access_token !== "string" || !access_token || typeof refresh_token !== "string" || !refresh_token ||
      typeof token_type !== "string" || token_type.toLowerCase() !== "bearer" ||
      typeof expires_in !== "number" || !Number.isInteger(expires_in) || expires_in <= 0 || expires_in > 3600) throw unavailable();
  return { access: access_token, refresh: refresh_token, received: started, expires: started + expires_in * 1000 };
}

export const unavailable = () => new ChatError("renewal", "Could not renew your sign-in. Try again later.");
const expired = () => new ChatError("unauthorized", "Sign in again.");
const offline = () => new ChatError("network", "Could not reach the sign-in service.");

function duringPause(pair: Pair, retry: NonNullable<Secret["retry"]>) {
  if (retry.disabled) throw new ChatError("deviceDisabled", "This device was disabled in the dashboard.");
  if (!retry.rejected && live(pair, Date.now())) return pair.access;
  throw retry.network ? offline() : unavailable();
}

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

/** Grows with each failure, up to a minute. The issuer can ask for a longer one. */
function pauseAfter(error: unknown, before?: Pause): Pause {
  const delay = Math.max(Math.min((before?.delay ?? 500) * 2, 60_000), error instanceof Refusal ? error.wait : 0);
  return { at: Date.now() + delay, delay };
}
/** What is left is longer than the pause itself only if the clock was set back. */
const lasts = ({ at, delay }: Pause) => at > Date.now() && at - Date.now() <= delay;

async function post(url: string, init: RequestInit, cloud: boolean, activate = false) {
  const started = Date.now();
  const reply = await fetch(url, {
    method: "POST", redirect: "error", credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(15_000), ...init,
  }).catch(() => { throw offline(); });
  if (activate && reply.status === 204) return;
  const body = await reply.json().catch(() => undefined);
  if (reply.status === 200 && !activate) return tokens(body, started);
  const code = cloud ? body?.error : body?.detail?.error;
  const header = reply.headers.get("Retry-After");
  const wait = header && /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header ?? "") - Date.now();
  if (cloud && reply.status === 400 && code === "unsupported_grant_type") throw new Legacy();
  throw new Refusal(activate ? false : cloud ? reply.status === 400 && code === "invalid_grant" : reply.status === 401 && code === "sign_in_required",
    reply.status === 403 && code === "device_disabled", Number.isFinite(wait) ? wait : 0, reply.status === 401 && code === "device_unavailable");
}

export function issuer(config: SignInConfig[keyof SignInConfig]) {
  let pause: Pause | undefined;
  const exchange = (swap: (key: string) => Promise<Pair | undefined>) => async (key: string) => {
    if (pause && lasts(pause)) return;
    try {
      const pair = await swap(key);
      pause = undefined;
      return pair;
    } catch (error) {
      pause = error instanceof Legacy ? { at: Infinity, delay: Infinity } : pauseAfter(error, pause);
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
    exchange: exchange((key) => post(config.key + "/exchange", bearer(key), false)),
    renew: (refresh_token: string) => post(config.key + "/refresh", { headers: { "content-type": "application/json" }, body: JSON.stringify({ refresh_token }) }, false),
    activate: (access: string) => post(config.key + "/activate", bearer(access), false, true),
  };
}

/** Caller holds the device lock. Every save commits one sealed blob and reads it back.
 * During a swap key is the old secret. From the first Cloud renewal attempt only pair can be used.
 * If a later save fails, live access goes on: the issuer takes the stored refresh token until a newer
 * one is used, and only a stored one is ever used. */
export async function access(api: ReturnType<typeof issuer>, stored: Secret, write: (next: Secret) => Promise<void>, rejected?: string): Promise<string> {
  const save = (next: Secret) => write(next).then(() => true, () => false);
  let { key, pair, swapping, retry } = stored;
  if (stored.ended) throw expired();
  const now = Date.now();
  if (pair && retry && lasts(retry)) {
    if (!retry.rejected && rejected === pair.access) {
      retry = { ...retry, rejected: true };
      await save({ key, pair, swapping, retry });
    }
    return duringPause(pair, retry);
  }
  if (!pair) {
    pair = await api.exchange(key);
    if (!pair) return key;
    swapping = true;
    // No proof has been sent. A full device can still use the original key.
    if (!await save({ key, pair, swapping })) return key;
  }
  if (!swapping && !retry && enough(pair, now) && rejected !== pair.access) return pair.access;
  try {
    if (swapping && api.activate) {
      try {
        await api.activate(pair.access);
      } catch (error) {
        if (!(error instanceof Refusal && error.stale)) throw error;
        rejected = pair.access;
        // An activation answer may have been lost before a long sleep.
        const renewed = await api.renew(pair.refresh);
        if (!renewed) throw unavailable();
        pair = renewed;
        if (!await save({ key, pair, swapping })) return pair.access;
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
    retry = { ...pauseAfter(error, retry), disabled: Boolean(refusal?.disabled),
      network: error instanceof ChatError && error.kind === "network", rejected: retry?.rejected || refusal?.disabled || rejected === pair.access };
    await save({ key, pair, swapping, retry });
    return duringPause(pair, retry);
  }
  // Keep the old key until the proof and the new pair have both survived a read.
  if (!swapping || await save({ key, pair, swapping })) await save({ key: pair.access, pair });
  if (!live(pair, Date.now())) throw unavailable();
  return pair.access;
}
