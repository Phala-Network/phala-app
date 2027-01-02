// The sample chat in an app that can also change texts in a folder, for tests. It keeps drafts, as a rewind needs that.
import { Storage } from "nsh";
import { start } from "../app/start";
import { plainStorage } from "../engine/storage";
import { utf8 } from "../service/bytes";
import { ChatDemo } from "./Demo";
import { sampleFolders } from "./folders";
import { SAMPLE_PLAN } from "./samples";

const files = { "schedule.csv": utf8("room,seats\nStudio,12"), "plan.md": utf8(SAMPLE_PLAN) };
void start((appearance) => (
  <ChatDemo model="" appearance={appearance} folder={["folder-read", "folder-create", "folder-edit"]} host={{ folders: sampleFolders(files), openDevice: async () => plainStorage(Storage, "drafts.") }} />
));
