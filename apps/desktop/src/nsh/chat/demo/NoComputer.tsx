// The sample chat with a service that has no computers, for tests.
import { start } from "../app/start";
import { ChatDemo } from "./Demo";

void start((appearance) => <ChatDemo host={{}} model="" appearance={appearance} computer={false} />);
