// The sample chat in an app that can use folders of its computer, for tests.
import { start } from "../app/start";
import { ChatDemo } from "./Demo";
import { sampleFolders } from "./folders";

void start((appearance) => <ChatDemo host={{ folders: sampleFolders(undefined, ["Workshop", "Reports"]) }} model="" appearance={appearance} folder={["folder-read"]} />);
