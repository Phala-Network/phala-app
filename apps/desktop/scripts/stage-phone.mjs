// The phone app in .nsh/phone and the device test's in .nsh/probe: the shared Chat
// staged as for the web, with their own entry, settings and native modules. Both are
// test builds, beside the real app on a phone: `phone/nsh.json` has the one id that they extend.
// Alone the phone app is the demo. With --service <file>, the settings of a service as for
// stage-chat.mjs, it is Chat with that service in .nsh/phone-service, and nothing of the demo is in it.
import { cp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { useAuditedCrates } from "./package-crates.mjs";
import { selectFeatures } from "./chat-features.mjs";
import "./stage-chat.mjs";

const root = path.resolve(import.meta.dirname, "..");
const module = path.join(root, "ext/phone-host");
const { values: { service } } = parseArgs({ options: { service: { type: "string" } } });
const { id } = JSON.parse(await readFile(path.join(root, "phone/nsh.json"), "utf8"));

/** Stages the app in `source` as `name`. */
async function stage(name, source, build, files) {
  const app = path.join(root, ".nsh", name);
  await rm(app, { recursive: true, force: true });
  await cp(path.join(root, ".nsh/chat"), app, { recursive: true });
  const settings = JSON.parse(await readFile(path.join(source, "nsh.json"), "utf8"));
  await writeFile(path.join(app, "nsh.json"), JSON.stringify({ ...settings, id: `${id}.${build}`, name: `${settings.name} Test` }, null, 2));
  await cp(path.join(module, "files.ts"), path.join(app, "src/phone/files.ts"));
  for (const file of files) await cp(file, path.join(app, path.basename(file)), { recursive: true });
  await useAuditedCrates(app, path.join(root, "phone/Cargo.lock"));
  console.log(app);
}

const name = service ? "phone-service" : "phone";
const phone = path.join(root, "phone"), probe = path.join(module, "probe");
await stage(name, phone, "test", [path.join(phone, "App.tsx"), path.join(phone, "icon")]);
const app = path.join(root, ".nsh", name);
await selectFeatures(app, name);
for (const file of ["host.ts", ...service ? ["service.tsx", "sign-in.ts", "sign-in-window.ts"] : []]) await cp(path.join(phone, file), path.join(app, "src/phone", file));
if (service) {
  const { addresses, releases } = JSON.parse(await readFile(service, "utf8"));
  // The list of the instances is the one request of the page's own. All others are Rust's, which NSH does not limit.
  const manifest = path.join(app, "nsh.json");
  const settings = JSON.parse(await readFile(manifest, "utf8"));
  settings.capabilities.network = { http: addresses.map((address) => new URL(address)).map(({ protocol, hostname }) => ({ host: hostname, schemes: [protocol.slice(0, -1)] })) };
  await writeFile(manifest, JSON.stringify(settings, null, 2));
  await writeFile(path.join(app, "App.tsx"), `import { startWithService } from "./src/phone/service";\nawait startWithService(${JSON.stringify({ addresses, releases })});\n`);
} else {
  await stage("probe", probe, "probe", [
    path.join(probe, "App.tsx"), path.join(probe, ".cargo"), path.join(root, "../../services/chat/fixtures/sealed.json"),
  ]);
}
