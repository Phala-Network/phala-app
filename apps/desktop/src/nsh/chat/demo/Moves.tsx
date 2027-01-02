// The sample chat in an app that can also move files in a folder, for tests. "narrow" in the storage under "trouble": the folder was allowed for less. "partly": only the first of a plan is certain.
import { Storage } from "nsh";
import { start } from "../app/start";
import { plainStorage } from "../engine/storage";
import { utf8 } from "../service/bytes";
import { ChatDemo } from "./Demo";
import { sampleFolders } from "./folders";
import { creationSamples } from "./samples";

const trouble = await Storage.getItem("trouble");
const moved = creationSamples.flatMap(({ steps }) => steps.flatMap(({ input }) => (input.moves as { from: string }[] | undefined)?.map(({ from }) => from) ?? []));
const folders = sampleFolders(Object.fromEntries(moved.map((path) => [path, utf8(path)])));
const control: typeof folders.control = async (account, request) => {
  const asked = JSON.parse(request);
  if (trouble === "partly" && asked.action === "move" && asked.expected) return JSON.stringify({ step: asked.step, error: "refused", text: "Could not verify the complete plan. Verified moves (numbered from 1): [1]. Check the folder." });
  return folders.control(account, trouble === "narrow" && asked.action === "allow" ? JSON.stringify({ ...asked, scope: "change" }) : request);
};
void start((appearance) => (
  <ChatDemo model="" appearance={appearance} folder={["folder-read", "folder-create", "folder-edit", "folder-move"]}
    host={{ folders: { ...folders, control }, openDevice: async () => plainStorage(Storage, "drafts.") }} />
));
