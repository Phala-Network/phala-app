// Phala's device sign-in and its keys, as a phone reaches them, and what the app needs to know of the
// stand-ins, all at one address: node phala.mjs <port> <settings.json of chat-stand-in>
// Whoever opens its page is let in, except while `POST /mock/hold/true` holds that back.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const [port, settings] = process.argv.slice(2);
const user = `user-${randomUUID().slice(0, 8)}`;
let signIns = 0, keys = 0, hold = false;
const devices = new Map(), live = new Set();
const json = (status, body) => ({ status, body: JSON.stringify(body) });
const refused = (error) => json(400, { detail: { error } });

/** What the driver asks for: how far the last sign-in is. */
const state = () => ({ signIns, keys, live: live.size, ...[...devices.values()].at(-1) });

const answers = {
  "GET /mock/settings": () => {
    const { service: { addresses, releases }, hardware } = JSON.parse(readFileSync(settings, "utf8"));
    return json(200, { hardware, service: { addresses, releases } });
  },
  "GET /mock/state": () => json(200, state()),
  "POST /mock/hold/true": () => { hold = true; return json(200, state()); },
  "POST /mock/hold/false": () => {
    hold = false;
    for (const device of devices.values()) device.approved ||= device.opened;
    return json(200, state());
  },
  "POST /api/v1/auth/device/code": () => {
    const code = `TEST-000${++signIns}`, device = randomUUID();
    devices.set(device, { code, opened: false, approved: false, polls: 0, used: false });
    return json(200, { device_code: device, user_code: code, verification_uri: `http://127.0.0.1:${port}/device`, expires_in: 900, interval: 1 });
  },
  "GET /device": () => {
    const device = [...devices.values()].at(-1);
    if (device) { device.opened = true; device.approved ||= !hold; }
    return { status: 200, type: "text/html; charset=utf-8", body: `<!doctype html><meta name="viewport" content="width=device-width"><title>Stand-in for Phala</title><h1>Stand-in for Phala</h1><p>Code: ${device?.code ?? "none"}</p>` };
  },
  "POST /api/v1/auth/device/token": (body) => {
    const device = devices.get(JSON.parse(body).device_code);
    if (!device || device.used) return refused("expired_token");
    device.polls++;
    if (!device.approved) return refused("authorization_pending");
    device.used = true;
    // The chat's stand-in for the provider takes such a key for this user, who stays the same.
    const key = `sk-${user}~studio`;
    keys++;
    live.add(key);
    return json(200, { access_token: key });
  },
  "GET /api/v1/private_ai/self": (_, key) => live.has(key)
    ? json(200, { user: { id: user, username: user }, funding: "credits", credits: { balance: "12.40", granted_balance: "0" }, workspace: { name: "Studio", slug: "studio" } })
    : json(401, {}),
  "POST /oauth/revoke": (body) => { live.delete(new URLSearchParams(body).get("token")); return json(200, { revoked: true }); },
};

createServer(async (request, response) => {
  const body = Buffer.concat(await request.toArray()).toString();
  const answer = answers[`${request.method} ${request.url}`]?.(body, request.headers.authorization?.slice("Bearer ".length)) ?? json(404, {});
  if (!/^\/(mock|favicon)/.test(request.url)) console.log(`  phala: ${request.method} ${request.url} ${answer.status}`);
  response.writeHead(answer.status, { "content-type": answer.type ?? "application/json", connection: "close" }).end(answer.body);
}).listen(Number(port), "127.0.0.1", () => console.log("phala ready"));
