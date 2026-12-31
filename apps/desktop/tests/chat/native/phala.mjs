// Phala's device sign-in, where everybody is let in at once. The second time it is
// for another workspace, and the third time another person: node phala.mjs <folder with key.pem and cert.pem>
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import path from "node:path";

const file = (name) => readFileSync(path.join(process.argv[2], name));
const [user, other] = [0, 1].map(() => `user-${randomUUID().slice(0, 8)}`);
let signIns = 0;
const ended = new Set();
const answers = (person) => ({
  "POST /api/v1/auth/device/code": { device_code: "test", user_code: "TEST", verification_uri: "https://cloud.phala.com/device", expires_in: 60, interval: 1 },
  // The key that the chat's stand-in for the provider takes for this user.
  "POST /api/v1/auth/device/token": { access_token: `sk-${["", user, `${user}~studio`, other][signIns] ?? `${user}~again${signIns}`}` },
  "GET /api/v1/private_ai/self": {
    user: { id: person?.split("~")[0], username: person?.split("~")[0] }, funding: "credits", credits: { balance: "12.40", granted_balance: "0" },
    workspace: person?.includes("~") ? { name: "Studio", slug: "studio" } : { name: "Test", slug: "test" },
  },
});
createServer({ key: file("key.pem"), cert: file("cert.pem") }, async (request, response) => {
  if (request.url === "/oauth/revoke") {
    ended.add(new URLSearchParams((await request.toArray()).join("")).get("token"));
    return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ revoked: true }));
  }
  if (ended.has(request.headers.authorization?.slice("Bearer ".length))) return response.writeHead(401).end();
  if (request.url.endsWith("/device/code")) signIns++;
  const answer = answers(request.headers.authorization?.slice("Bearer sk-".length))[`${request.method} ${request.url}`];
  response.writeHead(answer ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(answer ?? {}));
}).listen(443, "127.0.0.1");
