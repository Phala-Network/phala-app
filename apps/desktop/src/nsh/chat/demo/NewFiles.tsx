// The sample chat in an app that can also make new files in a folder, for tests. One of them cannot be verified, and one is moved before it is opened.
import { start } from "../app/start";
import { ChatDemo } from "./Demo";
import { sampleFolders } from "./folders";

const folders = sampleFolders();
let moved = "";
void start((appearance) => (
  <ChatDemo model="" appearance={appearance} folder={["folder-read", "folder-create"]} host={{ folders: {
    ...folders,
    async control(account, request) {
      const { action, step, input } = JSON.parse(request);
      if (action === "create" && input.path === "lost.md") return JSON.stringify({ step, error: "refused", text: "Could not verify the new file. Check the folder before trying again." });
      if (action === "create" && input.path === "moved.md") moved = step;
      return folders.control(account, request);
    },
    async read(account, request) {
      if (moved && JSON.parse(request).step === moved) throw new Error("Moved");
      return folders.read(account, request);
    },
  } }} />
));
