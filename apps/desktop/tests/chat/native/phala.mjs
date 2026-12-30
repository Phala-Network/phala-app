// Phala's device sign-in, where everybody is let in at once: node phala.mjs <folder with key.pem and cert.pem>
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import path from "node:path";

const file = (name) => readFileSync(path.join(process.argv[2], name));
const user = `user-${randomUUID().slice(0, 8)}`;
const answers = {
  "POST /api/v1/auth/device/code": { device_code: "test", user_code: "TEST", verification_uri: "https://cloud.phala.com/device", expires_in: 60, interval: 1 },
  // The key that the chat's stand-in for the provider takes for this user.
  "POST /api/v1/auth/device/token": { access_token: `sk-${user}` },
  "GET /api/v1/private_ai/self": { user: { username: user }, workspace: { name: "Test", slug: "test" } },
};
createServer({ key: file("key.pem"), cert: file("cert.pem") }, (request, response) => {
  const answer = answers[`${request.method} ${request.url}`];
  response.writeHead(answer ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(answer ?? {}));
}).listen(443, "127.0.0.1");
