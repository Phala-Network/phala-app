// The web app with sample replies, for previews.
import { start } from "../app/start";
import { openDevice } from "../device-web";
import { readPdf } from "../documents/pdf-web";
import { shrinkPicture } from "../picture-web";
import { voices } from "../read-aloud-web";
import { speech } from "../speech-web";
import { ChatDemo, readChoices } from "./Demo";

// No top-level await: see `src/nsh/App.tsx`.
void readChoices().then(({ model }) => start((appearance) => <ChatDemo host={{ readPdf, shrinkPicture, openDevice, speech, voices }} model={model} appearance={appearance} />));
