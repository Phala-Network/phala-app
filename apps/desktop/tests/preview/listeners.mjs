// Everything a page could reach: a name server that knows every name, a web server and a STUN server.
import { createSocket } from "node:dgram";
import { createServer } from "node:http";

const listen = (server, ...where) => new Promise((resolve, reject) => { server.once("error", reject); (server.bind ?? server.listen).call(server, ...where, resolve); });

/** `reached` has what came in with `word` in its name, so tests side by side do not mix. */
export async function startListeners() {
  const seen = new Set();
  let open = "";
  const names = createSocket("udp4");
  names.on("message", (question, { port, address }) => {
    const labels = [];
    let at = 12;
    for (; question[at]; at += question[at] + 1) labels.push(question.toString("latin1", at + 1, at + 1 + question[at]).toLowerCase());
    seen.add(`name ${labels.join(".")}`);
    const known = question.readUInt16BE(at + 1) === 1;
    const head = Buffer.from([question[0], question[1], 0x81, 0x80, 0, 1, 0, known ? 1 : 0, 0, 0, 0, 0]);
    const answer = known ? Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 1, 0, 4, 127, 0, 0, 1]) : Buffer.alloc(0);
    names.send(Buffer.concat([head, question.subarray(12, at + 5), answer]), port, address);
  });
  await listen(names, 53, "127.0.0.1");
  const web = createServer((request, response) => {
    seen.add(`request ${request.headers.host}${request.url}`);
    response.setHeader("access-control-allow-origin", "*");
    response.setHeader("content-type", "text/html");
    response.end(request.url === "/open" ? open : "");
  });
  await listen(web, 0, "127.0.0.1");
  const stun = createSocket("udp4");
  stun.on("message", () => seen.add("stun"));
  await listen(stun, 0, "127.0.0.1");
  return {
    web: web.address().port, stun: stun.address().port,
    reached: (word) => [...seen].filter((what) => what.includes(word)).sort(),
    /** Serves a page without any policy, and gives its address. */
    serve: (page) => { open = page; return `http://localhost:${web.address().port}/open`; },
    forget: () => seen.clear(),
    close: () => { names.close(); web.closeAllConnections(); web.close(); stun.close(); },
  };
}
