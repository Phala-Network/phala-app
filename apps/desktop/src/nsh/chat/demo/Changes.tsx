// The sample chat in an app that can also change texts in a folder, for tests and pictures. `demoEdit` in the page decides what goes wrong.
import { start } from "../app/start";
import { ChatDemo } from "./Demo";
import { sampleFolders } from "./folders";
import { SAMPLE_PLAN } from "./samples";
import { utf8 } from "../service/bytes";

const files = { "agenda.md": utf8("Thursday, 10 am — workshop"), "schedule.csv": utf8("room,seats\nStudio,12"), "plan.md": utf8(SAMPLE_PLAN) };
void start((appearance) => <ChatDemo model="" appearance={appearance} folder={["folder-read", "folder-create", "folder-edit"]} host={{ folders: sampleFolders(files) }} />);
