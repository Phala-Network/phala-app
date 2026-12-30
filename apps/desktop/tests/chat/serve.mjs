// Serves a folder: node serve.mjs <folder> <port>
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";

const [folder, port] = process.argv.slice(2);
const TYPES = {
  ".css": "text/css", ".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".wasm": "application/wasm",
};
createServer(async (request, response) => {
  const { pathname } = new URL(request.url, "http://localhost");
  const file = path.join(folder, path.normalize(pathname === "/" ? "/index.html" : pathname));
  try {
    const content = await readFile(file);
    response.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" }).end(content);
  } catch {
    response.writeHead(404).end();
  }
}).listen(Number(port), "localhost");
