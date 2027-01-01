// After `nsh package --target web`: what the web server must send with the build, a faster start, and words for a slow one.
//
//   node scripts/finish-web.mjs <staged app> <packaged folder>
//
// NSH's start files are loaded one after another, as each names the next. The links let the
// browser load them side by side.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const START = ["runtime", "page", "rewrite", "bootstrap", "realm", "loader"];

const [app, site] = process.argv.slice(2);
for (const name of ["_headers", "404.html"]) await copyFile(path.join(app, name), path.join(site, name));
// The page of shared chats has none.
if (existsSync(path.join(app, "notice.js"))) await copyFile(path.join(app, "notice.js"), path.join(site, "notice.js"));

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

// NSH's page shows a mark that turns. Who waits longer reads whose page it is, and that the next time is faster. It goes with the
// mark once the app is there. No script, and no style in the page, which its policy forbids.
const style = `#slow { animation: slow .3s 1s both; } #slow strong { display: block; font-size: 17px; } #slow p { margin: 4px 0 0; }
@keyframes slow { from { opacity: 0; visibility: hidden; } }
@media (prefers-reduced-motion: reduce) { #slow { animation-duration: 1ms; } }
`;
const sheet = `slow.${createHash("sha256").update(style).digest("hex").slice(0, 10)}.css`;
await writeFile(path.join(site, sheet), style);
links.push(`<link rel="stylesheet" href="./${sheet}">\n`);
const [, title] = /<title>(.*?)<\/title>/s.exec(page);
const words = `<div id="slow"><strong>${title}</strong><p>Loading. The first visit takes longer.</p><p lang="zh">正在加载，首次打开较慢。</p></div>`;
const MARK = /<div id="status"[^>]*>.*?<\/div>(?=<\/div>)/s;
if (!MARK.test(page)) throw new Error("NSH's page has no loading mark to put the words under.");
await writeFile(index, page.replace("</head>", `${links.join("")}</head>`).replace(MARK, (mark) => mark + words));
// Of the page as it was.
for (const packed of ["br", "gz"]) await rm(`${index}.${packed}`, { force: true });
