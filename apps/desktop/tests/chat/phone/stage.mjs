// After `stage-phone.mjs --service <any settings>`: lets that app use the stand-ins. node stage.mjs
import { cp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const app = path.resolve(import.meta.dirname, "../../../.nsh/phone-service");
await cp(path.join(import.meta.dirname, "App.tsx"), path.join(app, "App.tsx"));
// Lets this test build trust test hardware, where `nsh package` runs in the app's folder.
await cp(path.resolve(import.meta.dirname, "../../../ext/phone-host/probe/.cargo"), path.join(app, ".cargo"), { recursive: true });
const file = path.join(app, "nsh.json"), settings = JSON.parse(await readFile(file, "utf8"));
const host = settings.dependencies["phone-host"];
host.features = [...host.features ?? [], "mock-service"];
// The stand-ins speak plain HTTP, which both systems refuse to the page's own requests.
settings.android.usesCleartextTraffic = true;
settings.ios.infoPlist.NSAppTransportSecurity = { NSAllowsArbitraryLoads: true };
await writeFile(file, JSON.stringify(settings, null, 2));
