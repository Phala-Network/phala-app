// node tests/chat/short-tokens.mjs. Two real tabs, the app's sealed IndexedDB
// and Web Locks. Stub navigation, hardware verification and the issuer and Chat servers.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { chromium, firefox, webkit } from "playwright";

const modules = new Map();
for (const name of ["sign-in-web", "account-store", "device-web", "engine/sealed", "engine/storage", "engine/types", "payer-choice", "payer-facts", "short-tokens", "part", "service/bytes", "service/channel", "service/platform-web", "service/releases", "service/service", "service/report-check"]) {
  modules.set("/app/chat/" + name, stripTypeScriptTypes(await readFile("src/nsh/chat/" + name + ".ts", "utf8")));
}
modules.set("/app/chat/service/web/verifier.js", `export const createOhttpFetch=()=>({
  confirm:async()=>({transcript:{}}),fetch: (url,init)=>fetch(url,init)
});`);
modules.set("/shared/contracts", "export const API_KEY_PAGES={};");
modules.set("/app/chat/tab", "export function keepSelected(){}");
modules.set("/app/chat/nsh", `export const lifecycle=null, untracked=null, signal=x=>()=>x, batch=null, cleanup=null, platform={os:"web"},
  host={call:async (method,url)=>{if(method==="page.go"){window.leaving=url; throw new Error("navigated");}}};`);

async function run(browser, provider) {
  const cloud = provider === "phala";
  const origin = "https://chat.example";
  const client = cloud ? origin + "/client.json" : "chat";
  const resource = origin + "/api/v1/private_ai";
  let challenge, scopes;
  const context = await browser.newContext();
  let swaps = 0, renewals = 0, activated = false, revoked = false, offline = false, lose = false, refusal;
  let dead = true, messages = 0, life = 3600, off = false;
  let generation = 0, current, previous, access;
  const bad = [];
  const pair = () => {
    previous = current;
    current = "refresh-" + (++generation);
    access = "access-" + generation;
    return { access_token: access, refresh_token: current, expires_in: life, token_type: "Bearer" };
  };
  await context.route("**/*", async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    const json = (body, status = 200, headers) => route.fulfill({ json: body, status, headers });
    if (path === "/") return route.fulfill({ contentType: "text/html", body: "<title>Chat</title>" });
    if (path.startsWith("/app/chat/service/web/") && path !== "/app/chat/service/web/verifier.js") return route.fulfill({ contentType: "text/javascript", body: "export default '';" });
    if (modules.has(path)) return route.fulfill({ contentType: "text/javascript", body: modules.get(path).replaceAll('from "nsh"', 'from "/app/chat/nsh"') });
    if (path === "/favicon.ico") return route.fulfill({ status: 404 });
    if (offline) return route.abort();
    const fields = Object.fromEntries(new URLSearchParams(request.postData()));
    const bearer = request.headers().authorization;
    const invalid = () => { bad.push(path); return route.fulfill({ status: 400 }); };
    if (request.url().includes("refresh-") || request.url().includes("access-")) return invalid();
    if (path === "/v1/models") {
      messages++;
      if (bearer !== "Bearer " + (dead ? "legacy" : access)) return invalid();
      if (dead || messages === 1) return json({ error: { kind: "unauthorized" } }, 401);
      return json({ ok: true });
    }
    if (cloud && path === "/oauth/revoke" && fields.token?.startsWith("access-")) return json({ error: "unsupported_token_type" }, 400);
    if (!cloud && (path === "/key/activate" && bearer === "Bearer legacy" || off && request.method() === "POST" && path === "/key")) return json({ detail: { error: "not_available" } }, 404);
    if (cloud && path === "/oauth/token" && fields.client_id !== client) return invalid();
    if (path === "/oauth/token" && fields.grant_type === "authorization_code") {
      if (fields.client_id !== client || fields.redirect_uri !== origin + "/" || cloud && fields.resource !== resource) return invalid();
      if (createHash("sha256").update(fields.code_verifier).digest("base64url") !== challenge) return invalid();
      return json(cloud ? pair() : { access_token: "clerk" });
    }
    if (!cloud && bearer === "Bearer clerk") {
      if (!scopes.includes("user:org:read")) return json({}, 401);
      if (path === "/self") return json({ user_id: "user", user_name: "Alex", workspaces: [{ id: 1, name: "Team", is_default: true }] });
      if (path === "/balance") return json({ used_percent: null });
      if (path === "/key" && request.method() === "POST") {
        activated = false;
        return json({ api_key: "legacy" });
      }
    }
    if (path === "/self" && bearer === "Bearer " + access) return json({ user: { id: "user", username: "Alex" }, workspace: { name: "Team", slug: "team" } });
    if (cloud ? fields.grant_type === "urn:ietf:params:oauth:grant-type:token-exchange" : path === "/key/exchange") {
      if (activated || (cloud ? fields.subject_token !== "legacy" || fields.subject_token_type !== "urn:ietf:params:oauth:token-type:access_token" : bearer !== "Bearer legacy")) return invalid();
      if (dead) return cloud ? json({ error: "invalid_request" }, 400) : json({ detail: { error: "device_unavailable" } }, 401);
      swaps++;
      if (cloud && current) return json({ access_token: access, refresh_token: current, token_type: "bearer", expires_in: 3600 });
      const data = pair();
      if (swaps === 1) return route.abort();
      return json(data);
    }
    if (!cloud && path === "/key/activate" && bearer === "Bearer " + access) {
      if (!activated) { activated = true; if (swaps === 2) return route.abort(); }
      return route.fulfill({ status: 204 });
    }
    if (cloud ? fields.grant_type === "refresh_token" : path === "/key/refresh") {
      if (!cloud && !request.headers()["content-type"]?.startsWith("application/json")) return invalid();
      const refresh = cloud ? fields.refresh_token : request.postDataJSON().refresh_token;
      if (!refresh || (refresh !== previous && refresh !== current)) return invalid();
      renewals++;
      if (refusal) {
        const [status, error] = refusal;
        return json(cloud ? { error } : { detail: { error } }, status, { "retry-after": "60" });
      }
      const data = refresh === previous ? { access_token: access, refresh_token: current, token_type: "Bearer", expires_in: 3600 } : pair();
      if (!activated || lose) { activated = true; lose = false; return route.abort(); }
      return json(data);
    }
    if (cloud ? path === "/oauth/revoke" && fields.token === current : request.method() === "DELETE" && bearer === "Bearer " + current) {
      revoked = true;
      return route.fulfill({ status: cloud ? 200 : 204 });
    }
    return invalid();
  });
  const now = Date.now() - 3600_000;
  const open = async (page, seed = false, query = "") => {
    await page.goto(origin + "/" + query);
    await page.evaluate(async ({ provider, now, seed, client, resource }) => {
      window.time = now;
      Date.now = () => window.time;
      const { webSignIn } = await import("/app/chat/sign-in-web");
      const { openDevice } = await import("/app/chat/device-web");
      const store = await openDevice("sign-in");
      const id = provider + "-user";
      const person = { id, provider, name: "Alex" };
      if (seed) await store.writeBlob("sign-in", "accounts", JSON.stringify({ kept: { person, held: [{ id: "a", key: "legacy", workspace: "Team" }], paying: "a" }, dropped: [] }));
      const config = { client, shortTokens: true, authorize: location.origin + "/authorize", scope: provider === "phala" ? "private-ai:api-key" : "openid profile user:org:read", token: "/oauth/token", account: "/self",
        ...provider === "phala" ? { revoke: "/oauth/revoke", resource } : { key: "/key", balance: "/balance" } };
      window.service = webSignIn({ [provider]: config }, new URL(location.href), Promise.resolve(store));
      await service.restore();
      const { webPlatform, webReleases } = await import("/app/chat/service/platform-web");
      const { createService } = await import("/app/chat/service/service");
      const platform = webPlatform(webReleases({ service: ["test"], gateway: [] }), service.credential);
      const chat = createService(platform, [location.origin], id);
      window.send = () => chat.ask({ instance: location.origin, method: "GET", path: "/v1/models", once: true })
        .then(result => result.ok, error => error.kind);
      window.ask = async (elapsed, rejected) => {
        window.time = now + elapsed;
        try { return (await service.credential(id, rejected)).token; }
        catch (error) { return error.kind; }
      };
    }, { provider, now, seed, client, resource });
  };
  const a = await context.newPage(), b = await context.newPage();
  const ask = (page, elapsed = 0) => page.evaluate(ms => window.ask(ms), elapsed);
  await open(a, true);
  const deadResult = await a.evaluate(() => window.send());
  assert.deepEqual([messages, deadResult], [2, "unauthorized"]);
  dead = false;
  messages = 0;
  await open(a, true);
  assert.equal(await ask(a), "legacy");
  await open(a);
  assert.equal(await ask(a, 2000), cloud ? "access-1" : "access-2");
  await open(b);
  const both = await Promise.all([ask(a, 4000), ask(b, 4000)]);
  assert.deepEqual(both, [access, access]);
  assert.equal(swaps, 2);
  const sent = await a.evaluate(() => window.send());
  assert.deepEqual([messages, sent], [2, true]);
  const before = renewals;
  assert.equal(await ask(a, 29 * 60_000), access);
  assert.equal(renewals, before);
  const day = 86400_000;
  life = 1500;
  const after = await Promise.all([ask(a, day), ask(b, day)]);
  assert.deepEqual(after, [access, access]);
  assert.equal(renewals, before + 1);
  life = 3600;
  lose = true;
  assert.equal(await ask(a, 2 * day), "network");
  await open(a);
  assert.equal(await ask(a, 7 * day), access);
  assert.equal(await ask(b, 7 * day - 3600_000), access);
  let elapsed = 8 * day;
  for (refusal of [[403, "device_disabled"], [429, cloud ? "slow_down" : "rate_limited"], [503, "temporarily_unavailable"], [500, cloud ? "invalid_grant" : "sign_in_required"], [403, "client_not_allowed"]]) {
    const kind = refusal[1] === "device_disabled" ? "deviceDisabled" : "renewal";
    assert.equal(await ask(a, elapsed), kind);
    const calls = renewals;
    assert.equal(await ask(b, elapsed + 59_000), kind);
    assert.equal(renewals, calls);
    elapsed += day;
  }
  refusal = undefined;
  assert.equal(await ask(b, elapsed), access);
  offline = true;
  await a.evaluate(() => service.signOut(() => {}));
  assert.equal(await ask(b, elapsed), "unauthorized");
  offline = false;
  await open(b);
  await b.evaluate(() => service.payers.end(() => {}));
  assert.ok(revoked);
  const leave = async () => {
    const link = new URL(await b.evaluate(async provider => {
      const abort = new AbortController();
      try { await service.signIn(provider, abort.signal); }
      catch (error) { if (error.message !== "navigated") throw error; }
      return window.leaving;
    }, provider));
    scopes = link.searchParams.get("scope").split(" ");
    return link;
  };
  if (!cloud) {
    off = true;
    const first = await leave();
    challenge = first.searchParams.get("code_challenge");
    await open(b, false, "?code=test&state=" + first.searchParams.get("state"));
    await assert.rejects(b.evaluate(() => service.comeBack(async options => options[0].id)), /404/);
    assert.equal(await ask(b), "unauthorized");
    off = false;
  }
  const link = await leave();
  assert.equal(link.searchParams.get("scope"), cloud ? "private-ai:api-key offline_access" : "openid profile user:org:read");
  assert.equal(link.searchParams.get("code_challenge_method"), "S256");
  challenge = link.searchParams.get("code_challenge");
  assert.equal(link.searchParams.get("client_id"), client);
  assert.equal(link.searchParams.get("redirect_uri"), origin + "/");
  if (cloud) {
    assert.equal(link.searchParams.get("resource"), resource);
    assert.match(link.searchParams.get("installation_id"), /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  }
  await open(b, false, "?code=test&state=" + link.searchParams.get("state"));
  const id = await b.evaluate(async () => (await service.comeBack(async options => options[0].id)).id);
  assert.equal(id, provider + "-user");
  assert.equal(await ask(b), access);
  refusal = cloud ? [400, "invalid_grant"] : [401, "sign_in_required"];
  assert.equal(await ask(b, day), "unauthorized");
  await open(a);
  const n = renewals;
  assert.equal(await ask(a, day), "unauthorized");
  assert.equal(renewals, n);
  assert.deepEqual(bad, []);
  await context.close();
}

for (const engine of [chromium, firefox, webkit]) {
  const browser = await engine.launch();
  try {
    for (const provider of ["redpill", "phala"]) {
      await run(browser, provider);
      console.log(engine.name(), provider, "passed");
    }
  } finally { await browser.close(); }
}
