// The sample chat where something comes between, for tests. What does stands in the storage under "trouble".
import { Storage } from "nsh";
import { start } from "../app/start";
import { plainStorage } from "../engine/storage";
import { utf8 } from "../service/bytes";
import { ChatDemo } from "./Demo";
import { sampleFolders } from "./folders";
import { SAMPLE_PLAN } from "./samples";

const trouble = await Storage.getItem("trouble");
const texts = { "schedule.csv": utf8("room,seats\nStudio,12"), "plan.md": utf8(SAMPLE_PLAN) };
const files: Record<string, Uint8Array> = { ...texts };
const away: string[] = [];
const folders = sampleFolders(files, undefined, () => away, undefined, trouble === "notices" ? ["plan.md"] : []);
let made: Uint8Array | undefined;
const control: typeof folders.control = async (account, request) => {
  const asked = JSON.parse(request);
  const { action, phase } = asked;
  // Somebody changed the new file as the list was made, and put it back before the answer.
  if (trouble === "restored" && action === "preview") {
    files["invitation.md"] = made ?? utf8("Somebody else's");
    made ??= utf8("The workshop is on Friday, 11 am.");
  }
  if (trouble === "away" && action === "rewind" && phase === "prepare") away.push("Workshop");
  if (trouble === "stuck" && action === "rewind" && phase === "prepare") away.push("Workshop");
  if (trouble === "stuck" && action === "rewind" && phase === "endHere") throw new Error("Folder unavailable");
  if (trouble === "notices" && action === "finish") Object.assign(files, texts);
  const reply = await folders.control(account, trouble === "notices" && action === "allow" ? JSON.stringify({ ...asked, scope: "read" }) : request);
  if (trouble !== "notices" || action !== "recovery") return reply;
  const all = JSON.parse(reply);
  for (const [chat, those] of Object.entries<{ step: string }[]>(all.review)) all.review[chat] = those.flatMap((one) => [1, 2, 3, 4].map((n) => ({ ...one, step: `${one.step} ${n}` })));
  return JSON.stringify(all);
};
void start((appearance) => (
  <ChatDemo model="" appearance={appearance} folder={["folder-read", "folder-create", "folder-edit"]}
    host={{ folders: { ...folders, control }, openDevice: async () => plainStorage(Storage, "drafts."), saveFile: async () => true }} />
));
