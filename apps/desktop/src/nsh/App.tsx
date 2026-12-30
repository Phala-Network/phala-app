// The released app: the pages of the desktop app, also as the service's web UI.
import { language } from "./language";
import { start } from "./shell";

await language.restore();
start();
