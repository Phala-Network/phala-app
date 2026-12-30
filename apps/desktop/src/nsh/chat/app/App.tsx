// The web app.
import { openDevice } from "../device-web";
import { readPdf } from "../documents/pdf-web";
import { start } from "./start";

await start({ readPdf, openDevice });
