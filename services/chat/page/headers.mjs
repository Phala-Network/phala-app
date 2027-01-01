// Turns `_headers`, what a build of ours says of its own files (apps/desktop/scripts/web-headers.mjs),
// into settings of nginx:
//
//   node headers.mjs <site> >headers.conf
//
// Every file gets its own line, worked out here as Cloudflare Pages would: the rules in their
// order, `! Name` takes back. So nginx has nothing to match, and cannot match otherwise.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const site = process.argv[2];
const rules = [];
for (const line of readFileSync(path.join(site, "_headers"), "utf8").split("\n")) {
  if (!line.trim()) continue;
  if (!/^\s/.test(line)) { rules.push({ place: new RegExp(`^${line.split("*").map((part) => part.replace(/[\\^$.+?()[\]{}|]/g, "\\$&")).join(".*")}$`), lines: [] }); continue; }
  const [, off, name, value] = /^\s+(!\s*)?([A-Za-z-]+)(?::\s*(.*))?$/.exec(line) ?? [];
  if (!name || !rules.length || !off === !value) throw new Error(`_headers: ${line}`);
  rules.at(-1).lines.push({ off, name, value });
}
const headersOf = (place) => {
  const headers = new Map();
  for (const rule of rules) if (rule.place.test(place)) for (const { off, name, value } of rule.lines) {
    if (off) headers.delete(name); else headers.set(name, headers.has(name) ? `${headers.get(name)}, ${value}` : value);
  }
  return headers;
};
const files = readdirSync(site, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
  .map((entry) => `/${path.relative(site, path.join(entry.parentPath, entry.name))}`).filter((file) => file !== "/_headers" && !/\.(br|gz)$/.test(file)).sort();
// What is not there, and every fault, has the headers of that page, and nobody keeps it.
if (!files.includes("/404.html")) throw new Error("There is no 404.html.");
const none = headersOf("/404.html").set("Cache-Control", "no-store");
const all = new Map(files.map((file) => [file, file === "/404.html" ? none : headersOf(file)]));
const quoted = (text) => {
  if (/["\\$\n]/.test(text)) throw new Error(`nginx would read this otherwise: ${text}`);
  return `"${text}"`;
};
for (const name of [...new Set([none, ...all.values()].flatMap((headers) => [...headers.keys()]))].sort()) {
  const variable = `$sent_${name.toLowerCase().replaceAll("-", "_")}`;
  console.log(`map $uri ${variable} {\n  default ${quoted(none.get(name) ?? "")};`);
  for (const [file, headers] of all) if (headers.get(name) !== none.get(name)) console.log(`  ${quoted(file)} ${quoted(headers.get(name) ?? "")};`);
  console.log(`}\nadd_header ${name} ${variable} always;`);
}
