// The desktop app with Chat over sample data, as a web app in .nsh/home, to try it in a
// browser and to test it. It is the app's own code: only the platform checks of the session
// and the settings say "desktop", and `src/nsh/home/demo` answers in place of the background service.
// `--theme <file>` puts the tokens of another look over those of the app.
import { spawnSync } from "node:child_process";
import { cp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

const root = path.resolve(import.meta.dirname, "..");
const { values } = parseArgs({ options: { theme: { type: "string" } } });
const { status } = spawnSync(process.execPath, [path.join(root, "scripts/stage-chat.mjs")], { stdio: "inherit" });
if (status) process.exit(status);

const chat = path.join(root, ".nsh/chat");
const app = path.join(root, ".nsh/home");
const edit = async (file, change) => {
  const before = await readFile(path.join(app, file), "utf8");
  const after = change(before);
  if (after === before) throw new Error(`Nothing to change in ${file}`);
  await writeFile(path.join(app, file), after);
};
await rm(app, { recursive: true, force: true });
await cp(chat, app, { recursive: true, filter: (file) => path.relative(chat, file).split(path.sep)[0] !== ".nsh" });
await edit("src/nsh/session.ts", (text) => text.replace('isWeb = platform.os === "web"', "isWeb = !platform.os"));
await edit("src/nsh/chat/SettingsSheet.tsx", (text) => text.replace('isWeb = platform.os === "web"', "isWeb = !platform.os"));
// A browser has no window, tray or menu bar to set up.
await edit("src/nsh/shell.tsx", (text) => text.replace("isWeb ? undefined : setupDesktopWindow()", "undefined as ReturnType<typeof setupDesktopWindow> | undefined"));
await writeFile(path.join(app, "src/nsh/native.ts"), 'export { createBackend } from "./home/demo/service";\n');
await cp(path.join(root, "assets/tray"), path.join(app, "assets/tray"), { recursive: true });
await edit("nsh.json", (text) => JSON.stringify({ ...JSON.parse(text), id: "com.phala.preview.home" }));
await edit("tsconfig.json", (text) => JSON.stringify({ ...JSON.parse(text), include: ["*.tsx", "src/nsh/home/**/*"] }));
await writeFile(path.join(app, "App.tsx"), 'import "./src/nsh/home/demo/App";\n');
if (values.theme) {
  const look = JSON.parse(await readFile(values.theme, "utf8")).cssVars;
  await edit("src/nsh/theme.json", (text) => {
    const theme = JSON.parse(text);
    for (const [part, tokens] of Object.entries(look)) Object.assign(theme.cssVars[part], tokens);
    return JSON.stringify(theme, null, 2);
  });
}
console.log(app);
