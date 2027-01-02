// The web app with sample replies, for previews.
import { start } from "../app/start";
import { openDevice } from "../device-web";
import { guardClose } from "../close-web";
import { drawPdf } from "../documents/pdf-pages-web";
import { readPdf } from "../documents/pdf-web";
import { shrinkPicture } from "../picture-web";
import { voices } from "../read-aloud-web";
import { shareMenu } from "../share/share-web";
import { speech } from "../speech-web";
import { ChatDemo, readChoices } from "./Demo";

// No top-level await: see `src/nsh/App.tsx`.
void Promise.all([readChoices(), shareMenu()]).then(([{ model }, shareLink]) => start((appearance) => <ChatDemo host={{ readPdf, drawPdf, shrinkPicture, openDevice, speech, voices, shareLink, guardClose }} model={model} appearance={appearance} />));
