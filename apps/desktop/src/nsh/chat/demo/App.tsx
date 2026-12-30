// The web app with sample replies, for previews.
import { start } from "../app/start";
import { openDevice } from "../device-web";
import { readPdf } from "../documents/pdf-web";
import { ChatDemo, readChoices } from "./Demo";

const { model } = await readChoices();
await start((appearance) => <ChatDemo host={{ readPdf, openDevice }} model={model} appearance={appearance} />);
