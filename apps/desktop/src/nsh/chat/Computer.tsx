// The user's computer: what a reply shows of each step there, whether models may use it, and its files.
import { effect, type JSX, signal, Storage, Text, untracked, View } from "nsh";
import { Icon, icons, LIT_QUIET, PressTarget, Unfold, WorkingMark } from "../ui";
import type { AssistantMessage, GivenFile, Message, ToolPart } from "./engine/types";
import { countText, sentences, t, type TextKey } from "./i18n";
import { savedAs } from "./preview/FileCards";
import { saveItem } from "./preview/save";
import { isFolderStep, isOthersStep } from "./reply-parts";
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

const hasFailed = ({ error, output }: ToolPart) => Boolean(error || output?.killed || output?.exit);

/** What the model says that a command does, in one line and without marks that turn the direction of the text around it. */
const described = ({ input }: ToolPart) => words(input.description).slice(0, 200).replace(/\s+/g, " ").replace(/[\p{Cc}\p{Cf}]/gu, "").trim();

/** The same for somebody who does not read commands. A step that failed is said to have only where that is the `end` of the work. */
function plainLabelOf(part: ToolPart, active: boolean, end: boolean): string {
  const failed = !active && end && hasFailed(part);
  if (part.name !== "run_command" || known(ENDS, part.error)) return labelOf(part, active);
  const about = described(part);
  if (about) return failed ? `${about} · ${countText("folder.missed", 1)}` : about;
  return t(`computer.work.${active ? "running" : failed ? "failed" : part.state === "input-available" ? "unfinished" : "done"}`);
}

/** One line that says what was done, or why not. `active`: what follows it has yet to begin. */
function labelOf(part: ToolPart, active: boolean): string {
  const { name, state, error, output } = part;
  const stage = error ? "failed" : active ? "running" : state === "input-available" ? "unfinished" : "done";
  if (folderStep(part)) {
    const action = known(["list", "search", "read"], name.slice("folder_".length));
    return action ? t(`folderStep.${action}.${stage}`, { path: words(part.input.path) || t("folderStep.root"), query: words(part.input.query) }) : t("folderStep.step");
  }
  if (error && !["invalid", "refused", "tooLarge", "storageFull", "limit"].includes(error)) return t(`computer.${known(ENDS, error) ?? "unavailable"}`);
  if (name === "run_command" && described(part)) return described(part);
  const [command] = words(part.input.command).trim().split("\n");
  if (name === "run_command" && command) return t(stage === "done" && (output?.killed || output?.exit) ? "computer.run.failed" : `computer.run.${stage}`, { command });
  const file = nameOf(part);
  if (name === "write_file" && file) return t(`computer.write.${stage}`, { name: file });
  if (name === "edit_file" && file) return t(`computer.edit.${stage}`, { name: file });
  if (name === "give_file" && file) return t(`computer.give.${stage}`, { name: file });
  if (isOthersStep(part)) return t(stage === "done" ? "computer.otherTool" : "computer.otherToolUnfinished", { name });
  return t("computer.invalid");
}

/** Why a step failed, or what else to know of how it ended. */
function noteOf({ error, output, shortened }: ToolPart): string {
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
export function ComputerStep(props: { part: ToolPart; active: boolean; /** It is one of several in a line that was opened. */ listed?: boolean; /** Nothing of the work came after it. */ end: boolean; open: boolean; onToggle: () => void }) {
  const label = () => props.listed ? labelOf(props.part, props.active) : plainLabelOf(props.part, props.active, props.end);
  const input = () => folderStep(props.part) ? "" : (isOthersStep(props.part) ? Object.keys(props.part.input).length ? JSON.stringify(props.part.input, null, 2) : "" : words(props.part.input.command) || words(props.part.input.content) || (Object.keys(props.part.input).length && !nameOf(props.part) ? JSON.stringify(props.part.input, null, 2) : "")).trimEnd();
  /** Why a folder step failed is told to the model in fixed words. */
  const written = () => folderStep(props.part) && props.part.error ? "" : props.part.output?.text?.replace(/\n$/, "") ?? "";
  const note = () => noteOf(props.part);
  const edit = () => props.part.name === "edit_file" && words(props.part.input.old_string) ? { before: words(props.part.input.old_string), after: words(props.part.input.new_string) } : undefined;
  const opens = () => Boolean(input() || edit() || written() || note());
  return (
    // A file that it gave is among those below the reply.
    <If when={props.listed || props.active || !props.part.output?.file}>
      <View class="gap-2">
        <PressTarget disabled={!opens()} accessibilityLabel={label()} accessibilityState={{ expanded: props.open }} onPress={props.onToggle}
          class="min-h-7 pointer-coarse:min-h-(--touch) max-w-full flex-row items-center gap-1.5 self-start rounded-(--radius-control)">
          <If when={props.active} else={<Icon source={folderStep(props.part) ? icons.folder : icons.monitor} size={14} muted />}><WorkingMark working /></If>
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

/** What was read and searched in a folder. */
function folderSummary(steps: readonly ToolPart[]): string {
  const done = steps.filter(({ state }) => state === "output-available");
  const read = new Set(done.filter(({ name }) => name === "folder_read").map(({ input }) => `${input.folder} ${words(input.path)}`)).size;
  const searched = done.filter(({ name }) => name === "folder_search").length;
  const missed = steps.length - done.length;
  return [read ? countText("folder.read", read) : !searched && done.length && t("folder.looked"), searched && countText("folder.searched", searched), missed && countText("folder.missed", missed)].filter(Boolean).join(" · ");
}

/** Steps that follow one another, and the thoughts around them: what goes on now, then what was done. Opens to them. */
export function StepsLine(props: { steps: readonly ToolPart[]; /** The last of them is a thought. */ thinks: boolean; active: boolean; end: boolean; open: boolean; onToggle: () => void; children: JSX.Element }) {
  const inFolder = () => folderStep(props.steps[0]!);
  const label = () => {
    const last = props.steps.at(-1)!, count = props.steps.length;
    if (props.active) return props.thinks ? t("message.thinking") : plainLabelOf(last, true, false);
    if (inFolder()) return folderSummary(props.steps);
    if (count === 1 || known(ENDS, last.error)) return plainLabelOf(last, false, props.end);
    return [t("computer.work.done"), countText("computer.steps", count), props.end && hasFailed(last) && t("computer.workFailed")].filter(Boolean).join(" · ");
  };
  return (
    <View class="gap-2">
      <PressTarget accessibilityLabel={label()} accessibilityState={{ expanded: props.open }} onPress={props.onToggle}
        class={`-ml-2 min-h-7 pointer-coarse:min-h-(--touch) max-w-full flex-row items-center gap-1.5 self-start rounded-(--radius-control) px-2 ${LIT_QUIET}`}>
        <If when={props.active} else={<Icon source={inFolder() ? icons.folder : icons.monitor} size={14} muted />}><WorkingMark working /></If>
        <Text class="truncate min-w-0 shrink text-sm text-muted-foreground">{label()}</Text>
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

const hasStep = ({ parts }: AssistantMessage) => parts.some((part) => part.type === "tool" && !folderStep(part) && !isOthersStep(part));

/** Under the first reply with a step: what the computer is. `known`: the user has used it before, maybe on another device. */
export function ComputerNote(props: { message: AssistantMessage; known: boolean }) {
  effect(() => {
    const { message } = props;
    if (told() !== null || props.known || !hasStep(message)) return;
    untracked(() => told.set(message.id));
    void Storage.setItem(TOLD, message.id).catch(() => {});
  });
  return <If when={told() === props.message.id && hasStep(props.message)}><Text role="status" class="text-xs leading-4 text-muted-foreground">{t("computer.about")}</Text></If>;
}
