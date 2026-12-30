// The web app.
import { openDevice } from "../device-web";
import { readPdf } from "../documents/pdf-web";
import { speech } from "../speech-web";
import { start } from "./start";

await start({ readPdf, openDevice, speech });
