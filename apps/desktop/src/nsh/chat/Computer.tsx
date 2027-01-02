// The user's computer: what a reply shows of each step there, whether models may use it, and its files.
import { effect, type JSX, signal, Storage, Text, untracked, View } from "nsh";
import { Button, Icon, icons, LIT_QUIET, PressTarget, Unfold, WorkingMark } from "../ui";
import { marked } from "./engine/hidden";
import type { AssistantMessage, GivenFile, Message, ToolPart } from "./engine/types";
import { countText, sentences, t, type TextKey } from "./i18n";
import { savedAs } from "./preview/FileCards";
import { saveItem } from "./preview/save";
import { isFolderStep } from "./reply-parts";
import type { ChatStore } from "./store";

const TOLD = "chat.computerStep";

/** The reply under which this device says what the computer is: the first one with a step that is seen here. `null`: none yet. */
const told = signal<string | null | undefined>(undefined);
void Storage.getItem(TOLD).then(told.set, () => told.set(null));

/** After these the model could not go on with the computer. */
const ENDS = ["busy", "noneFree", "files", "deleted", "lost", "unavailable"] as const;
const LIMITS = ["time", "memory", "processes", "output"] as const;
const known = <T extends string>(all: readonly T[], one: string | undefined) => all.find((each) => each === one);
const words = (value: unknown) => typeof value === "string" ? value : "";
const nameOf = (part: ToolPart) => words(part.input.path).split("/").filter(Boolean).at(-1) ?? "";

const folderStep = (part: ToolPart): boolean => isFolderStep(part);

const isCreation = ({ name }: ToolPart) => name === "folder_create";
const isMade = ({ state, error }: ToolPart) => state === "output-available" && !error;
/** What a step that made no file says of it. The words for the model are fixed English. */
const SAID = [
  ["Denied", "denied"], ["Folder access was removed", "removed"], ["Could not verify", "unverified"], ["Name already in use", "taken"], ["Limit of", "limit"], ["File too large", "tooLarge"],
  ["Cannot create files on a network drive", "network"], ["This name is hidden", "name"], ["Could not open this folder", "folder"], ["Could not create the file", "failed"],
] as const;
const saidOf = ({ error, output }: ToolPart) => error ? SAID.find(([start]) => output?.text?.startsWith(start))?.[1] : undefined;

/** Of a tool of another app, in a chat that was taken over. */
const isOthers = ({ name, error }: ToolPart) => !error && !["run_command", "write_file", "edit_file", "give_file"].includes(name);

/** One line that says what was done, or why not. */
function labelOf(part: ToolPart, active: boolean): string {
  const { name, state, error, output } = part;
  const stage = state !== "input-available" ? error ? "failed" : "done" : active ? "running" : "unfinished";
  if (folderStep(part)) {
    if (isCreation(part)) {
      // Its folder was taken off, and what came of it is not known yet.
      if (state === "input-available" && output) return t("folderStep.create.checking", { path: marked(words(part.input.path)) });
      const said = saidOf(part);
      return t(`folderStep.create.${said === "denied" || said === "removed" || said === "unverified" ? said : stage === "done" && !isMade(part) ? "failed" : stage}`, { path: marked(words(part.input.path)) });
    }
    const action = known(["list", "search", "read"], name.slice("folder_".length));
    return action ? t(`folderStep.${action}.${stage}`, { path: words(part.input.path) || t("folderStep.root"), query: words(part.input.query) }) : t("folderStep.step");
  }
  if (error && !["invalid", "refused", "tooLarge", "storageFull", "limit"].includes(error)) return t(`computer.${known(ENDS, error) ?? "unavailable"}`);
  const [command] = words(part.input.command).trim().split("\n");
  if (name === "run_command" && command) return t(stage === "done" && (output?.killed || output?.exit) ? "computer.run.failed" : `computer.run.${stage}`, { command });
  const file = nameOf(part);
  if (name === "write_file" && file) return t(`computer.write.${stage}`, { name: file });
  if (name === "edit_file" && file) return t(`computer.edit.${stage}`, { name: file });
  if (name === "give_file" && file) return t(`computer.give.${stage}`, { name: file });
  if (isOthers(part)) return t(stage === "done" ? "computer.otherTool" : "computer.otherToolUnfinished", { name });
  return t("computer.invalid");
}

/** Why a step failed, or what else to know of how it ended. */
function noteOf(part: ToolPart): string {
  const { error, output, shortened } = part;
  if (isCreation(part)) {
    const said = saidOf(part);
    return said && said !== "denied" && said !== "removed" ? t(`create.${said}`) : "";
  }
  const limit = known(LIMITS, output?.killed);
  return sentences(
    error === "tooLarge" ? t("computer.tooLarge") : error === "storageFull" ? t("computer.storageFull") : error === "limit" ? t("computer.limit") : undefined,
    limit && t(`computer.killed.${limit}`),
    Boolean(output?.exit) && t("computer.exit", { code: String(output!.exit) }),
    output?.places !== undefined && countText("computer.places", output.places),
    (shortened || output?.length !== undefined) && t("computer.beginning"),
  );
}

/** One step of a reply. Models and programs wrote what is in it, so it is shown as text and nothing else. */
export function ComputerStep(props: { part: ToolPart; active: boolean; open: boolean; onToggle: () => void }) {
  const label = () => labelOf(props.part, props.active);
  const input = () => folderStep(props.part) ? "" : (isOthers(props.part) ? Object.keys(props.part.input).length ? JSON.stringify(props.part.input, null, 2) : "" : words(props.part.input.command) || words(props.part.input.content) || (Object.keys(props.part.input).length && !nameOf(props.part) ? JSON.stringify(props.part.input, null, 2) : "")).trimEnd();
  /** Why a folder step failed is told to the model in fixed words. */
  const written = () => folderStep(props.part) && (props.part.error || isCreation(props.part)) ? "" : props.part.output?.text?.replace(/\n$/, "") ?? "";
  const note = () => noteOf(props.part);
  const edit = () => props.part.name === "edit_file" && words(props.part.input.old_string) ? { before: words(props.part.input.old_string), after: words(props.part.input.new_string) } : undefined;
  const opens = () => Boolean(input() || edit() || written() || note());
  return (
    // A file that it gave is among those below the reply.
    <If when={!props.part.output?.file}>
      <View class="gap-2">
        <PressTarget disabled={!opens()} accessibilityLabel={label()} accessibilityState={{ expanded: props.open }} onPress={props.onToggle}
          class="min-h-7 pointer-coarse:min-h-(--touch) max-w-full flex-row items-center gap-1.5 self-start rounded-(--radius-control)">
          <If when={props.active && props.part.state === "input-available"} else={<Icon source={folderStep(props.part) ? icons.folder : icons.monitor} size={14} muted />}><WorkingMark working /></If>
          <Text class="line-clamp-2 min-w-0 shrink text-sm text-muted-foreground">{label()}</Text>
          <If when={opens()}><Icon source={props.open ? icons.chevronDown : icons.chevronRight} size={14} muted /></If>
        </PressTarget>
        <If when={props.open && opens()}>
          <Unfold class="gap-3 rounded-(--radius-group) bg-muted px-4 py-3">
            <If when={input()}><Passage title={t(props.part.name === "run_command" ? "computer.command" : "computer.content")} text={input()} /></If>
            <If when={edit()}>{(edit) => <><Passage title={t("computer.before")} text={edit().before} /><Passage title={t("computer.after")} text={edit().after} /></>}</If>
            <If when={written()}><Passage title={t(!folderStep(props.part) ? "computer.output" : props.part.name === "folder_read" ? "computer.content" : "folder.files")} text={written()} /></If>
            <If when={note()}><Text class="text-xs leading-4 text-muted-foreground">{note()}</Text></If>
          </Unfold>
        </If>
      </View>
    </If>
  );
}

/** Steps in a folder that follow one another: what goes on now, then what was done. Opens to the steps. */
export function FolderWork(props: { steps: readonly ToolPart[]; active: boolean; open: boolean; onToggle: () => void; children: JSX.Element }) {
  const running = () => { const last = props.steps.at(-1); return props.active && last?.state === "input-available" ? last : undefined; };
  const label = () => {
    const now = running();
    if (now) return labelOf(now, true);
    /** Whether a file was made is said of each, and never in a number of steps. */
    const creations = props.steps.filter(isCreation);
    const say = (those: readonly ToolPart[], several: "folder.created" | "folder.unverified" | "folder.notCreated") => those.length === 1 ? labelOf(those[0]!, false) : those.length && countText(several, those.length);
    /** One without a result may have made its file too. */
    const isUnverified = (part: ToolPart) => part.state === "input-available" || saidOf(part) === "unverified";
    const others = props.steps.filter((part) => !isCreation(part));
    const done = others.filter(({ state }) => state === "output-available");
    const read = new Set(done.filter(({ name }) => name === "folder_read").map(({ input }) => `${input.folder} ${words(input.path)}`)).size;
    const searched = done.filter(({ name }) => name === "folder_search").length;
    const missed = others.length - done.length;
    return [
      say(creations.filter(isMade), "folder.created"), say(creations.filter(isUnverified), "folder.unverified"), say(creations.filter((part) => !isMade(part) && !isUnverified(part)), "folder.notCreated"),
      read ? countText("folder.read", read) : !searched && done.length && t("folder.looked"), searched && countText("folder.searched", searched), missed && countText("folder.missed", missed),
    ].filter(Boolean).join(" · ");
  };
  return (
    <View class="gap-2">
      <PressTarget accessibilityLabel={label()} accessibilityState={{ expanded: props.open }} onPress={props.onToggle}
        class={`-ml-2 min-h-7 pointer-coarse:min-h-(--touch) max-w-full flex-row items-center gap-1.5 self-start rounded-(--radius-control) px-2 ${LIT_QUIET}`}>
        <If when={running()} else={<Icon source={icons.folder} size={14} muted />}><WorkingMark working /></If>
        <Text class="line-clamp-2 min-w-0 shrink text-sm text-muted-foreground">{label()}</Text>
        <Icon source={props.open ? icons.chevronDown : icons.chevronRight} size={14} muted />
      </PressTarget>
      <If when={props.open}><Unfold class="gap-2 pl-5">{props.children}</Unfold></If>
    </View>
  );
}

function Passage(props: { title: string; text: string }) {
  return (
    <View class="gap-1">
      <Text class="text-xs font-medium text-muted-foreground">{props.title}</Text>
      <Text class="select-text font-mono text-xs leading-5 text-foreground">{props.text}</Text>
    </View>
  );
}

/** Saves a file that a model gave in the open chat where the user chooses. */
export async function saveGiven(store: ChatStore, file: GivenFile) {
  if (store.saveFile) await saveItem({ name: savedAs(file), load: () => store.engine.givenFile(file.blob!) }, store.saveFile);
}

/** Whether the service saves the files after this reply: it had the computer to the end. */
const saves = ({ parts }: AssistantMessage) => {
  const steps = parts.filter((part): part is ToolPart => part.type === "tool" && !folderStep(part));
  return steps.length > 0 && !steps.some(({ error }) => known(ENDS, error));
};

/** What happens to the files of the computer once the reply is written. */
export function filesNote(message: AssistantMessage): string | undefined {
  if (message.unsavedFiles) return t(({ tooLarge: "computer.unsaved.tooLarge", storageFull: "computer.unsaved.storageFull" } satisfies Record<string, TextKey> as Record<string, TextKey>)[message.unsavedFiles] ?? "computer.unsaved");
  return message.status === "done" && message.run.state === "open" && saves(message) ? t("computer.saving") : undefined;
}

/** Whether its run has the computer now, from the first step until the files are saved. Where a reply goes on in another run, its earlier steps say nothing, so there only one under way counts. */
export const hasComputer = (message: Message | undefined) => message?.role === "assistant" && hasStep(message) && saves(message)
  && (message.responses.every(({ runId }) => runId === message.run.id) || message.parts.at(-1)?.type === "tool")
  && (message.status === "streaming" || (message.status === "done" && message.run.state === "open"));

const hasStep = ({ parts }: AssistantMessage) => parts.some((part) => part.type === "tool" && !folderStep(part) && !isOthers(part));

/** Under a reply: while a step is under way, that it is, with a way to stop it, and under the first one with a step what it is. */
export function ComputerUse(props: { message: AssistantMessage; working: boolean; onStop?: () => void }) {
  const inUse = () => {
    const last = props.message.parts.at(-1);
    return props.working && last?.type === "tool" && !folderStep(last) && last.state === "input-available";
  };
  effect(() => {
    const { message } = props;
    if (told() !== null || !hasStep(message)) return;
    untracked(() => told.set(message.id));
    void Storage.setItem(TOLD, message.id).catch(() => {});
  });
  return (
    <>
      <If when={inUse()}>
        <View class="flex-row flex-wrap items-center gap-2">
          <Text role="status" class="text-xs text-muted-foreground">{t("computer.inUse")}</Text>
          <If when={props.onStop}>{(stop) => <Button size="xs" label={t("composer.stop")} icon={icons.stop} onPress={() => stop()()} />}</If>
        </View>
      </If>
      <If when={told() === props.message.id && hasStep(props.message)}><Text role="status" class="text-xs leading-4 text-muted-foreground">{t("computer.about")}</Text></If>
    </>
  );
}
