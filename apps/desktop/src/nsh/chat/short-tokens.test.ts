import { afterEach, expect, test } from "nsh/test";
import { access, issuer, type Secret } from "./short-tokens";

const config = { authorize: "", account: "", client: "chat", scope: "", token: "/oauth/token" };
const cloud = { ...config, resource: "", revoke: "/oauth/revoke" };
const redpill = { ...config, key: "/key", balance: "" };
const fetchBefore = globalThis.fetch;
const clock = Date.now;
afterEach(() => { globalThis.fetch = fetchBefore; Date.now = clock; });

/** Simulated durable state and a provider that accepts exactly the current
 * and preceding refresh. Stopping at an edge discards every later write. */
async function exercise(phala: boolean, cut: number, renewal: boolean) {
  let disk: Secret = { key: "legacy" };
  let now = 0, serial = 0, generation = 0, activated = false, closed = false;
  let step = 0, cutAt = 0;
  let current = "", previous = "", latest = "";
  let reused = false, early = false, stale = false, premature = false;
  Date.now = () => now;
  const stop = () => {
    if (++step === cutAt) closed = true;
    if (closed) throw new Error("closed");
  };
  const save = async (next: Secret) => {
    stop();
    if (!activated && next.key !== "legacy") premature = true;
    disk = JSON.parse(JSON.stringify(next));
    stop(); // committed, before read-back
  };
  globalThis.fetch = async (url, init) => {
    stop();
    const headers = new Headers(init?.headers);
    const form = init?.body instanceof URLSearchParams ? init.body : undefined;
    const swapping = phala ? form?.has("subject_token") : url === "/key/exchange";
    const proof = url === "/key/activate";
    if (swapping) {
      if (activated) stale = true;
      if (!phala || !current) current = "r" + ++generation;
    } else {
      const refresh = form?.get("refresh_token") ?? (proof ? undefined : JSON.parse(String(init?.body)).refresh_token);
      if (disk.pair?.refresh !== current && disk.pair?.refresh !== previous) early = true;
      if (proof && headers.get("authorization") !== "Bearer " + disk.pair?.access) early = true;
      if (!proof) {
        if (refresh === current) {
          previous = current;
          current = "r" + ++generation;
        } else if (refresh !== previous) reused = true;
      }
      activated = true;
    }
    stop(); // server committed, reply lost
    if (proof) return new Response(null, { status: 204 });
    latest = "a" + ++serial;
    return Response.json({ access_token: latest, refresh_token: current, expires_in: 3600, token_type: "Bearer" });
  };
  const read = () => access(issuer(phala ? cloud : redpill), JSON.parse(JSON.stringify(disk)), save);
  if (renewal) { await read(); now += 29 * 60_000 + 1; }
  step = 0;
  cutAt = cut;
  await read().catch((error) => { if (!closed) throw error; });
  const count = step;
  cutAt = 0;
  closed = false;
  const result = await read();
  expect([early, premature, reused, stale]).toEqual([false, false, false, false]);
  expect(result).toBe(latest);
  if (renewal) expect(serial).toBeGreaterThan(1);
  expect(disk.key).toBe(result);
  expect(disk.pair?.refresh).toBe(current);
  expect(activated).toBe(true);
  return count;
}

test("restart at every server and storage boundary of a swap and a renewal, in shuffled order", async () => {
  const cases: Array<() => Promise<number>> = [];
  for (const phala of [true, false]) for (const renewal of [false, true]) {
    const steps = await exercise(phala, 0, renewal);
    for (let cut = 1; cut <= steps; cut++) cases.push(() => exercise(phala, cut, renewal));
  }
  let seed = 23591;
  while (cases.length) {
    seed = (seed * 16807) % 2147483647;
    const [run] = cases.splice(seed % cases.length, 1);
    if (run) await run();
  }
});

test("only the exact issuer refusal on renewal ends the sign-in", async () => {
  for (const phala of [true, false]) {
    const api = issuer(phala ? cloud : redpill);
    const code = phala ? "invalid_grant" : "sign_in_required";
    const terminal = phala ? 400 : 401;
    for (const [status, error] of [[500, code], [403, "device_disabled"], [403, "client_not_allowed"], [503, "temporarily_unavailable"],
      [429, "slow_down"], [404, "not_available"], [400, "invalid_request"], [401, "device_unavailable"], [terminal, code]] as const) {
      const pair = { access: "test-access", refresh: "test-refresh", received: 0, expires: 0 };
      let disk: Secret = { key: pair.access, pair };
      const save = async (next: Secret) => { disk = next; };
      const body = { error, message: pair.refresh };
      globalThis.fetch = async () => Response.json(phala ? body : { detail: body }, { status });
      const failure = await access(api, disk, save).catch((failure) => failure);
      expect(String(failure)).not.toContain(pair.refresh);
      const expired = status === terminal && error === code;
      expect(failure.kind).toBe(expired ? "unauthorized" : error === "device_disabled" ? "deviceDisabled" : "renewal");
      expect(disk.pair).toEqual(expired ? undefined : pair);
      expect(Boolean(disk.ended)).toBe(expired);
    }
  }
});

test("an exchange refusal leaves the key usable, and a 401 renews only the refused access token", async () => {
  for (const config of [cloud, redpill]) {
    let disk: Secret = { key: "legacy" };
    const save = async (next: Secret) => { disk = next; };
    const api = issuer(config);
    for (const error of ["invalid_request", "unsupported_grant_type", "not_available", "invalid_grant"]) {
      globalThis.fetch = async () => Response.json({ error }, { status: 400 });
      expect(await access(api, disk, save)).toBe("legacy");
    }
    const pair = { access: "original", refresh: "secret", received: Date.now(), expires: Date.now() + 3600000 };
    disk = { key: pair.access, pair };
    let n = 0;
    globalThis.fetch = async () => Response.json({ access_token: "new" + ++n, refresh_token: "new-secret", expires_in: 3600, token_type: "Bearer" });
    expect(await access(api, disk, save, pair.access)).toBe("new1");
    expect(await access(api, disk, save, pair.access)).toBe("new1");
  }
});

const live = (age: number): Secret => ({
  key: "access", pair: { access: "access", refresh: "refresh", received: Date.now() - age, expires: Date.now() - age + 3600_000 },
});
const granted = () => Response.json({ access_token: "fresh", refresh_token: "next", expires_in: 3600, token_type: "Bearer" });

test("a transient renewal failure keeps working access during backoff, never a rejected or disabled token", async () => {
  for (const config of [cloud, redpill]) {
    const api = issuer(config);
    let disk = live(30 * 60_000);
    const save = async (next: Secret) => { disk = next; };
    let calls = 0;
    globalThis.fetch = async () => { calls++; return Response.json({}, { status: 503 }); };
    expect(await access(api, disk, save)).toBe("access");
    expect(await access(api, disk, save)).toBe("access");
    expect(calls).toBe(1);
    await expect(access(api, disk, save, "access")).rejects.toThrow("renew");
    await expect(access(api, disk, save)).rejects.toThrow("renew");
    disk = live(30 * 60_000);
    globalThis.fetch = async () => Response.json(config === cloud ? { error: "device_disabled" } : { detail: { error: "device_disabled" } }, { status: 403 });
    await expect(access(api, disk, save)).rejects.toThrow("disabled");
    await expect(access(api, disk, save)).rejects.toThrow("disabled");
  }
});

test("an unanswered renewal of an expired token is a network failure, including during backoff", async () => {
  const api = issuer(cloud);
  let disk = live(3600_000);
  globalThis.fetch = async () => { throw new TypeError("offline"); };
  for (let n = 0; n < 2; n++) {
    const failure = await access(api, disk, async next => { disk = next; }).catch(error => error.kind);
    expect(failure).toBe("network");
  }
});

test("setting the clock back eight hours cannot prolong a pause", async () => {
  const api = issuer(cloud);
  let now = clock();
  Date.now = () => now;
  let disk = live(3600_000);
  const save = async (next: Secret) => { disk = next; };
  now += 8 * 3600_000;
  globalThis.fetch = async () => Response.json({}, { status: 503 });
  await expect(access(api, disk, save)).rejects.toThrow("renew");
  now -= 8 * 3600_000;
  globalThis.fetch = async () => granted();
  expect(await access(api, disk, save)).toBe("fresh");
});

test("a failed exchange pauses without blocking the key, and a failed proof uses the stored access", async () => {
  for (const config of [cloud, redpill]) {
    const api = issuer(config);
    let now = clock(), calls = 0;
    Date.now = () => now;
    let disk: Secret = { key: "legacy" };
    const save = async (next: Secret) => { disk = next; };
    globalThis.fetch = async () => ++calls === 2 ? granted() : Response.json({}, { status: 503 });
    expect(await access(api, disk, save)).toBe("legacy");
    expect(await access(api, disk, save)).toBe("legacy");
    expect(calls).toBe(1);
    now += 60_000;
    expect(await access(api, disk, save)).toBe("fresh");
    expect(disk.key).toBe("legacy");
    expect(disk.pair?.refresh).toBe("next");
  }
});

test("RedPill renews a stale first token and saves its replacement before retrying activation", async () => {
  const api = issuer(redpill);
  let disk: Secret = { ...live(3600_000), key: "legacy", swapping: true };
  const calls: string[] = [];
  globalThis.fetch = async (url, init) => {
    const bearer = new Headers(init?.headers).get("authorization");
    calls.push(String(url));
    if (bearer === "Bearer access") return Response.json({ detail: { error: "device_unavailable" } }, { status: 401 });
    if (url === "/key/refresh" && JSON.parse(String(init?.body)).refresh_token === "refresh") return granted();
    if (bearer === "Bearer fresh" && disk.pair?.refresh === "next" && disk.key === "legacy") return new Response(null, { status: 204 });
    return Response.json({}, { status: 400 });
  };
  expect(await access(api, disk, async next => { disk = next; })).toBe("fresh");
  expect(calls).toEqual(["/key/activate", "/key/refresh", "/key/activate"]);
  expect(disk.key).toBe("fresh");
});

test("a device full after the swap goes on with live access, and asks with the stored refresh token", async () => {
  for (const config of [cloud, redpill]) for (const swapping of [undefined, true]) for (const away of [false, true]) {
    const api = issuer(config);
    const disk: Secret = { ...live(30 * 60_000), key: swapping ? "legacy" : "access", swapping };
    const sent: string[] = [];
    globalThis.fetch = async (url, init) => {
      const body = init?.body instanceof URLSearchParams ? init.body.get("refresh_token") : init?.body && JSON.parse(String(init.body)).refresh_token;
      sent.push(body ?? new Headers(init?.headers).get("authorization"));
      return away ? Response.json({}, { status: 503 }) : url === "/key/activate" ? new Response(null, { status: 204 }) : granted();
    };
    const save = async () => { throw new Error("full"); };
    const proof = config === redpill && swapping;
    for (let n = 0; n < 2; n++) expect(await access(api, disk, save)).toBe(away || proof ? "access" : "fresh");
    expect(sent).toEqual(Array(2).fill(proof ? "Bearer access" : "refresh"));
    // A refused token is not given again, whether or not that can be noted.
    if (away) await expect(access(api, disk, save, "access")).rejects.toThrow("renew");
  }
});

test("a full device shows a session that the issuer ended as ended", async () => {
  for (const config of [cloud, redpill]) {
    globalThis.fetch = async () => config === cloud ? Response.json({ error: "invalid_grant" }, { status: 400 })
      : Response.json({ detail: { error: "sign_in_required" } }, { status: 401 });
    const failure = await access(issuer(config), live(30 * 60_000), async () => { throw new Error("full"); }).catch(error => error.kind);
    expect(failure).toBe("unauthorized");
  }
});

test("an issuer that hangs at the exchange is asked after growing pauses of up to a minute", async () => {
  for (const config of [cloud, redpill]) {
    const api = issuer(config);
    let now = clock(), calls = 0;
    Date.now = () => now;
    globalThis.fetch = async () => { calls++; now += 15_000; throw new DOMException("", "TimeoutError"); };
    const ask = () => access(api, { key: "legacy" }, async () => {});
    for (const pause of [1, 2, 4, 8, 16, 32, 60, 60]) {
      const before = calls;
      expect(await ask()).toBe("legacy");
      expect(calls).toBe(before + 1);
      now += pause * 1000 - 1;
      expect(await ask()).toBe("legacy");
      expect(calls).toBe(before + 1);
      now++;
    }
    // A clock that was set back does not prolong it.
    const before = calls;
    await ask();
    now -= 8 * 3600_000;
    await ask();
    expect(calls).toBe(before + 2);
  }
});
