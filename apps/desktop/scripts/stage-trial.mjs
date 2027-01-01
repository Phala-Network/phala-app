// The Chat trial as an app of its own for `nsh package`: this app with Chat, and with the
// name, icons and modules of the trial. Its identity is src-tauri/tauri.trial.conf.json.
import { cp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { serviceEntry } from "./chat-entry.mjs";
import { stageProject } from "./package-app-store.mjs";

const root = path.resolve(import.meta.dirname, "..");
const own = (file) => path.join(root, "packaging/trial", file);

/** The trial of this build. Its packages sort before the release that it is made from. */
export function trialVersion(version, build = process.env.PAP_TRIAL_BUILD?.trim() || "0") {
  if (!/^(0|[1-9]\d{0,8})$/.test(build)) throw new Error("PAP_TRIAL_BUILD must be a number");
  return `${version.split("-")[0]}-trial.${build}`;
}

/** Refuses settings with which nobody could open a chat, such as those of service.example.json. */
export function checkService({ addresses, releases }) {
  const real = (address) => new URL(address).protocol === "https:" && !/(^|\.)example\.com$/.test(new URL(address).hostname);
  if (!Array.isArray(addresses) || !addresses.length || !addresses.every(real)) throw new Error("`addresses` must be the https addresses of the service");
  const listed = releases?.url !== undefined && real(releases.url) && Object.keys(releases.root ?? {}).length > 0;
  const fixed = ["service", "gateway"].every((kind) => releases?.[kind]?.length > 0);
  if (!listed && !fixed) throw new Error("`releases` must hold the accepted releases, or the address and root of their signed list");
}

export async function stageTrialProject(scratch, manifest, { productName, identifier }, service) {
  checkService(JSON.parse(await readFile(service, "utf8")));
  const entry = await serviceEntry(service, "./src/nsh/AppWithService");
  Object.assign(manifest, { name: productName, id: identifier, entry: "App.tsx", schemes: [identifier] });
  manifest.window.title = productName;
  const project = await stageProject(scratch, manifest, "trial", ["node_modules/pdfjs-dist", "node_modules/@mermaid-js"]);
  await writeFile(path.join(project, "App.tsx"), entry);
  await writeFile(path.join(project, "src/nsh/product.ts"), `import mark from "./assets/app-icon-light.png";\nexport const PRODUCT = ${JSON.stringify(productName)};\nexport const MARK = mark;\n`);
  await cp(own("icons/icon.png"), path.join(project, "src-tauri/icons/icon.png"));
  await cp(own("tray"), path.join(project, "assets/tray"), { recursive: true });
  for (const look of ["light", "dark"]) await cp(own(`app-icon-${look}.png`), path.join(project, `src/nsh/assets/app-icon-${look}.png`));
  return project;
}
