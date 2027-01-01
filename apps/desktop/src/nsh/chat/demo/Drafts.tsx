// The sample chat on a device that keeps drafts, where a test can read them.
import { Storage } from "nsh";
import { start } from "../app/start";
import { plainStorage } from "../engine/storage";
import { ChatDemo } from "./Demo";

void start((appearance) => <ChatDemo host={{ openDevice: async () => plainStorage(Storage, "drafts.") }} model="" appearance={appearance} />);
