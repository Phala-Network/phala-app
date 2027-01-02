// The sample chat with a folder that was allowed for less, where a change cannot be verified. For tests. Saving is refused the first time.
import { Storage } from "nsh";
import { start } from "../app/start";
import { plainStorage } from "../engine/storage";
import { utf8 } from "../service/bytes";
import { ChatDemo } from "./Demo";
import { sampleFolders } from "./folders";
import { SAMPLE_PLAN } from "./samples";

const folders = sampleFolders({ "schedule.csv": utf8("room,seats\nStudio,12"), "plan.md": utf8(SAMPLE_PLAN) }, undefined, undefined, undefined, ["plan.md"]);
const control: typeof folders.control = (account, request) => {
  const asked = JSON.parse(request);
  return folders.control(account, asked.action === "allow" ? JSON.stringify({ ...asked, scope: "read" }) : request);
};
let saves = 0;
void start((appearance) => (
  <ChatDemo model="" appearance={appearance} folder={["folder-read", "folder-create", "folder-edit"]}
    host={{ folders: { ...folders, control }, openDevice: async () => plainStorage(Storage, "drafts."), saveFile: async () => saves++ > 0 }} />
));
