// The released app: the pages of the desktop app, also as the service's web UI.
import { language } from "./language";
import { start } from "./shell";

// No top-level await: it splits the web build, and NSH then loses the texts of the split files.
void language.restore().then(() => start());
