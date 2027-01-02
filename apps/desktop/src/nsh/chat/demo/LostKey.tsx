// The same after the loss of the key that keeps the permissions, for tests.
import { start } from "../app/start";
import { ChatDemo } from "./Demo";
import { sampleFolders } from "./folders";

void start((appearance) => <ChatDemo host={{ folders: sampleFolders(undefined, ["Workshop"], undefined, "lostKey") }} model="" appearance={appearance} folder={["folder-read"]} />);
