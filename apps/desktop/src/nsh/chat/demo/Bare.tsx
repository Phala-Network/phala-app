// The sample chat with nothing that a platform adds, for tests.
import { start } from "../app/start";
import { ChatDemo } from "./Demo";

await start((appearance) => <ChatDemo host={{}} model="" appearance={appearance} />);
