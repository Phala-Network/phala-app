// The phone app: Chat, the account, settings and verification, with what the
// phone itself does from ext/phone-host. It has no proxy.
import { PdfReader } from "pdf-reader";
import { pdfReader } from "./src/nsh/chat/documents/pdf-native";
import { start } from "./src/nsh/chat/pilot/start";
import { shareFile } from "./src/phone/files";

await start({ saveFile: shareFile, readPdf: pdfReader((file, room) => PdfReader.read(file, room)) });
