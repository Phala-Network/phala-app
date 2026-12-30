// Development and preview builds of the desktop app: Chat first, for now with
// sample replies, then the pages of `App.tsx`. Releases never use this entry.
import { ChatDemo, readChoices } from "./chat/pilot/Demo";
import { appearance, report, saveAppearance } from "./session";
import { start } from "./shell";

const { model } = await readChoices();
start((props) => (
  <ChatDemo model={model} active={props.active} appearance={{ value: () => appearance() ?? "system", set: (value) => void saveAppearance(value).catch(report) }} />
));
