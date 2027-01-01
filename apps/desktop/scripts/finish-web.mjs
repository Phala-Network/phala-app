// After `nsh package --target web`: what the web server must send with the build, and a faster start.
//
//   node scripts/finish-web.mjs <staged app> <packaged folder>
//
// NSH's start files are loaded one after another, as each names the next. The links let the
// browser load them side by side.
import { copyFile, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const START = ["runtime", "page", "rewrite", "bootstrap", "realm", "loader"];

const [app, site] = process.argv.slice(2);
for (const name of ["_headers", "404.html"]) await copyFile(path.join(app, name), path.join(site, name));

const index = path.join(site, "index.html");
const page = await readFile(index, "utf8");
const { host } = JSON.parse(/id="nsh-app">(.*?)<\/script>/s.exec(page)[1]);
const scripts = async (folder) => (await readdir(path.join(site, folder))).filter((file) => file.endsWith(".js")).map((file) => `${folder}/${file}`);
const browser = (await readdir(site)).find((name) => name.startsWith("browser."));
const there = await scripts(browser);
const start = START.map((name) => `${browser}/${name}.js`);
const missing = start.filter((file) => !there.includes(file));
if (missing.length) throw new Error(`NSH starts in another way now: ${missing.join(", ")} is not there.`);
const links = [...(host ? [path.posix.normalize(host)] : []), ...start, ...await scripts("facades")].map((file) => `<link rel="modulepreload" href="./${file}">\n`);
await writeFile(index, page.replace("</head>", `${links.join("")}</head>`));
// Of the page as it was.
for (const packed of ["br", "gz"]) await rm(`${index}.${packed}`, { force: true });
