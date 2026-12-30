// The phone app: Chat, the account, settings and verification, with what the
// phone itself does from ext/phone-host. It has no proxy.
import { openDevice } from "./device";
import { PdfReader } from "pdf-reader";
import { pdfReader } from "./src/nsh/chat/documents/pdf-native";
import { start } from "./src/nsh/chat/pilot/start";
import { incoming, shareFile } from "./src/phone/files";

await start({ openDevice, saveFile: shareFile, incoming, readPdf: pdfReader((file, room) => PdfReader.read(file, room)) });
