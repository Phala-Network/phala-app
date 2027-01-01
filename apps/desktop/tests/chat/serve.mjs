// Serves a folder, with the headers of its file `_headers` if there is one: node serve.mjs <folder> <port>
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";

const [folder, port] = process.argv.slice(2);
const TYPES = {
  ".css": "text/css", ".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".wasm": "application/wasm",
};
const text = await readFile(path.join(folder, "_headers"), "utf8").catch(() => "");
const missing = await readFile(path.join(folder, "404.html")).catch(() => "");
const rules = text.split("\n\n").filter(Boolean).map((rule) => {
  const [place, ...lines] = rule.trimEnd().split("\n");
  return { place: new RegExp(`^${place.split("*").map(RegExp.escape).join(".*")}$`), headers: lines.map((line) => line.trim().split(/: (.*)/, 2)) };
});
/** As Cloudflare Pages does it, also for a file that is missing, which nobody may keep: all rules for a place count, in their order. A header set twice is joined, `! Name` takes it back. */
function headersFor(pathname) {
  const sent = {};
  for (const { place, headers } of rules) {
    if (!place.test(pathname)) continue;
    for (const [name, value] of headers) {
      if (name.startsWith("! ")) delete sent[name.slice(2).toLowerCase()];
      else sent[name.toLowerCase()] = [sent[name.toLowerCase()], value].filter(Boolean).join(", ");
    }
  }
  return sent;
}
// Without a limit for idle connections: a browser may use one just as it is closed, and then lacks a file.
createServer({ keepAliveTimeout: 0 }, async (request, response) => {
  const { pathname } = new URL(request.url, "http://localhost");
  const file = path.join(folder, path.normalize(pathname === "/" ? "/index.html" : pathname));
  try {
    const content = await readFile(file);
    // With its length, as a web server sends a file that it does not compress: by that Chromium sees that one is too large for its cache.
    // Without it, tabs that open together share the download, and all but one fail when it does not fit.
    response.writeHead(200, { ...headersFor(pathname), "content-length": content.length, "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" }).end(content);
  } catch {
    response.writeHead(404, { ...headersFor(pathname), "cache-control": "no-store", "content-type": "text/html" }).end(missing);
  }
}).listen(Number(port), "localhost");
