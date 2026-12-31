// Checks that the policy of frame.html names its script, or writes it there: node hash.mjs [--write]
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const file = path.join(import.meta.dirname, "frame.html");
const text = await readFile(file, "utf8");
const [, script] = /<script>([^]*?)<\/script>/.exec(text);
const right = text.replace(/'sha256-[^']*'/, `'sha256-${createHash("sha256").update(script).digest("base64")}'`);
if (process.argv.includes("--write")) await writeFile(file, right);
else if (right !== text) throw new Error("frame.html has changed: run `node src/nsh/chat/preview/hash.mjs --write`");
