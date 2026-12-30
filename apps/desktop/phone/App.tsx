// The phone app: Chat, the account, settings and verification, with what the
// phone itself does from ext/phone-host. It has no proxy.
import { start } from "./src/nsh/chat/pilot/start";
import { shareFile } from "./src/phone/files";
import { readPdf } from "./src/phone/pdf";

await start({ saveFile: shareFile, readPdf });
