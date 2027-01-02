// The sample chat in an app that can also make new files in a folder, for tests. One of them cannot be verified, and one is moved before it is opened.
// After a folder is taken off it takes a while to say what came of a step. Once a second folder is picked, the list of them comes back empty.
import { start } from "../app/start";
import { ChatDemo } from "./Demo";
import { sampleFolders } from "./folders";

const folders = sampleFolders();
let moved = "";
let removed = false;
let picks = 0;
void start((appearance) => (
  <ChatDemo model="" appearance={appearance} folder={["folder-read", "folder-create"]} host={{ folders: {
    ...folders,
    async choose(account) { picks++; return folders.choose(account); },
    async control(account, request) {
      const { action, step, input } = JSON.parse(request);
      if (action === "create" && input.path === "lost.md") return JSON.stringify({ step, error: "refused", text: "Could not verify the new file. Check the folder before trying again." });
      if (action === "create" && input.path === "moved.md") moved = step;
      if (action === "remove") removed = true;
      if (action === "outcome" && removed) await new Promise((resolve) => setTimeout(resolve, 1500));
      if (action === "folders" && picks > 1) return "[]";
      return folders.control(account, request);
    },
    async read(account, request) {
      if (moved && JSON.parse(request).step === moved) throw new Error("Moved");
      return folders.read(account, request);
    },
  } }} />
));
