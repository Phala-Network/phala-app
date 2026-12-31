// Serves a folder, with the headers of its file `_headers` if there is one: node serve.mjs <folder> <port>
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";

const [folder, port] = process.argv.slice(2);
const TYPES = {
  ".css": "text/css", ".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".wasm": "application/wasm",
};
const text = await readFile(path.join(folder, "_headers"), "utf8").catch(() => "");
const rules = text.split("\n\n").filter(Boolean).map((rule) => {
  const [place, ...lines] = rule.trimEnd().split("\n");
  return { place, headers: lines.map((line) => line.trim().split(/: (.*)/, 2)) };
});
// The last one counts, so a line that takes back an earlier one (`! Name`) needs nothing more.
const headersFor = (pathname) => Object.fromEntries(rules.filter(({ place }) => place.endsWith("*") ? pathname.startsWith(place.slice(0, -1)) : place === pathname)
  .flatMap(({ headers }) => headers.filter(([name]) => !name.startsWith("!"))));
// Without a limit for idle connections: a browser may use one just as it is closed, and then lacks a file.
createServer({ keepAliveTimeout: 0 }, async (request, response) => {
  const { pathname } = new URL(request.url, "http://localhost");
  const file = path.join(folder, path.normalize(pathname === "/" ? "/index.html" : pathname));
  try {
    const content = await readFile(file);
    response.writeHead(200, { ...headersFor(pathname), "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" }).end(content);
  } catch {
    response.writeHead(404).end();
  }
}).listen(Number(port), "localhost");
