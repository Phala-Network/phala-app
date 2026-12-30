// The phone app: Chat, the account, settings and verification, with what the
// phone itself does from ext/phone-host. It has no proxy.
import { openDevice } from "./device";
import { PdfReader } from "pdf-reader";
import { PhoneLock } from "phone-host";
import { pdfReader } from "./src/nsh/chat/documents/pdf-native";
import { start } from "./src/nsh/chat/app/start";
import { ChatDemo, readChoices } from "./src/nsh/chat/demo/Demo";
import { incoming, shareFile } from "./src/phone/files";

const host = { openDevice, saveFile: shareFile, incoming, lock: PhoneLock, readPdf: pdfReader((file, room) => PdfReader.read(file, room)) };
const { model } = await readChoices();
await start((appearance) => <ChatDemo host={host} model={model} appearance={appearance} />, PhoneLock);
