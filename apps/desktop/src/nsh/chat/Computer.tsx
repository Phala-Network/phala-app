// The user's computer: what a reply shows of each step there, whether models may use it, and its files.
import { effect, type JSX, signal, Storage, Text, untracked, View } from "nsh";
import { Icon, icons, LIT_QUIET, PressTarget, Unfold, WorkingMark } from "../ui";
import type { AssistantMessage, GivenFile, Message, ToolPart } from "./engine/types";
import { countText, sentences, t, type TextKey } from "./i18n";
import { savedAs } from "./preview/FileCards";
import { saveItem } from "./preview/save";
import { hasFailed, isDocumentStep, isFolderStep, isOthersStep, workEnd } from "./reply-parts";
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

/** What the model says that a command does, in one line and without marks that turn the direction of the text around it. */
const described = ({ input }: ToolPart) => words(input.description).slice(0, 200).replace(/\s+/g, " ").replace(/[\p{Cc}\p{Cf}]/gu, "").trim();

export type End = NonNullable<ReturnType<typeof workEnd>>["how"];

/** The same for somebody who does not read commands. What failed is said only where the work ended with it, or nothing more could be done. */
function plainLabelOf(part: ToolPart, active: boolean, end: End | undefined): string {
  if (known(ENDS, part.error) || folderStep(part) && !end) return labelOf(part, active);
  const isCommand = part.name === "run_command", about = isCommand && described(part);
  if (isCommand ? !about : hasFailed(part) && end !== "stopped") {
    return !isCommand && end ? labelOf(part, false) : t(`computer.work.${active ? "running" : end ?? "done"}`);
  }
  const label = about || labelOf(part, active || part.state === "input-available");
  return end ? `${t(`computer.end.${end}`)} · ${label}` : label;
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

/** Why a step failed, in a line below its name. */
function reasonOf(part: ToolPart): string {
  if (folderStep(part) || !hasFailed(part) || known(ENDS, part.error)) return "";
  return noteOf({ ...part, shortened: undefined, output: part.output && { killed: part.output.killed, exit: part.output.exit } })
    || (part.error === "refused" ? words(part.output?.text).trim().split("\n")[0]! : "") || t("computer.invalid");
}

/** What opens: a step, a thought, or several of them. */
export function Line(props: { label: string; accessibilityLabel?: string; icon: "folder" | "computer" | "thought" | "link" | "document"; active: boolean; open?: boolean; /** Whether there is something to open. */ opens?: boolean; onToggle: () => void; /** Beside it. */ children?: JSX.Element }) {
  return (
    <PressTarget disabled={props.opens === false} accessibilityLabel={props.accessibilityLabel ?? props.label} accessibilityState={props.open === undefined ? undefined : { expanded: props.open }} onPress={props.onToggle}
      class={`-ml-2 min-h-7 pointer-coarse:min-h-(--touch) max-w-full flex-row items-center gap-1.5 self-start rounded-(--radius-control) px-2 ${props.opens === false ? "" : LIT_QUIET}`}>
      <If when={props.active || props.icon === "thought"} else={<Icon source={props.icon === "link" ? icons.link : props.icon === "document" ? icons.fileText : props.icon === "folder" ? icons.folder : icons.monitor} size={14} muted />}><WorkingMark working={props.active} /></If>
      <Text class={`${props.active ? "truncate" : "line-clamp-2"} min-w-0 shrink text-sm text-muted-foreground`}>{props.label}</Text>
      <If when={props.opens !== false}><Icon source={props.open ? icons.chevronDown : icons.chevronRight} size={14} muted /></If>
      {props.children}
    </PressTarget>
  );
}

export function documentLabel({ name, state, error }: ToolPart, active: boolean) {
  if (error) return t("document.writeFailed");
  if (state === "input-available") return t(active ? "document.changing" : "document.interrupted");
  return t(name === "document_create" ? "document.created" : "document.updated");
}

const iconOf = (part: ToolPart) => folderStep(part) ? "folder" as const : "computer" as const;

const inputOf = (part: ToolPart) => folderStep(part) ? "" : (isOthersStep(part) ? Object.keys(part.input).length ? JSON.stringify(part.input, null, 2) : "" : words(part.input.command) || words(part.input.content) || (Object.keys(part.input).length && !nameOf(part) ? JSON.stringify(part.input, null, 2) : "")).trimEnd();
const editOf = ({ name, input }: ToolPart) => name === "edit_file" && words(input.old_string) ? { before: words(input.old_string), after: words(input.new_string) } : undefined;
/** Why a folder step failed is told to the model in fixed words. */
const writtenBy = (part: ToolPart) => folderStep(part) && part.error ? "" : part.output?.text?.replace(/\n$/, "") ?? "";
export const hasDetails = (part: ToolPart) => Boolean(inputOf(part) || editOf(part) || writtenBy(part) || noteOf(part));

/** What is in a step. Models and programs wrote it, so it is shown as text and nothing else. */
export function StepDetails(props: { part: ToolPart }) {
  return (
    <Unfold class="gap-3 rounded-(--radius-group) bg-muted px-4 py-3">
      <If when={inputOf(props.part)}>{(input) => <Passage title={t(props.part.name === "run_command" ? "computer.command" : "computer.content")} text={input()} />}</If>
      <If when={editOf(props.part)}>{(edit) => <><Passage title={t("computer.before")} text={edit().before} /><Passage title={t("computer.after")} text={edit().after} /></>}</If>
      <If when={writtenBy(props.part)}>{(written) => <Passage title={t(!folderStep(props.part) ? "computer.output" : props.part.name === "folder_read" ? "computer.content" : "folder.files")} text={written()} />}</If>
      <If when={noteOf(props.part)}>{(note) => <Text class="text-xs leading-4 text-muted-foreground">{note()}</Text>}</If>
    </Unfold>
  );
}

/** One step among others, or one that an app did in a chat that was taken over. */
export function ComputerStep(props: { part: ToolPart; active: boolean; open: boolean; onToggle: () => void }) {
  const label = () => [hasFailed(props.part) && described(props.part) && t("computer.end.failed"), labelOf(props.part, props.active)].filter(Boolean).join(" · ");
  const opens = () => hasDetails(props.part);
  return (
    <View class="gap-2">
      <View>
        <Line label={label()} icon={iconOf(props.part)} active={props.active} open={props.open} opens={opens()} onToggle={props.onToggle} />
        <If when={reasonOf(props.part)}>{(reason) => <Text class="line-clamp-2 pl-5 text-xs leading-4 text-muted-foreground">{reason()}</Text>}</If>
      </View>
      <If when={props.open && opens()}><StepDetails part={props.part} /></If>
    </View>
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

/** The line for steps that follow one another: what goes on now, then what was done, or how it ended if not well. `thinks`: the last of them is a thought. */
export function stepsLabel(steps: readonly ToolPart[], { thinks, active, end }: { thinks: boolean; active: boolean; end?: End }): string {
  const last = steps.at(-1)!, count = steps.length;
  if (active) return thinks ? t("message.thinking") : plainLabelOf(last, true, undefined);
  const stopped = end === "stopped" && t("computer.end.stopped");
  // The one that was stopped did not fail.
  if (folderStep(last)) return [stopped, folderSummary(stopped ? steps.filter(({ state }) => state !== "input-available") : steps)].filter(Boolean).join(" · ");
  if (count === 1 || known(ENDS, last.error)) return plainLabelOf(last, false, end);
  return `${stopped || t(end === "failed" ? "computer.lastFailed" : end ? "computer.end.unfinished" : "computer.work.done")} · ${countText("computer.steps", count)}`;
}
export const stepsIcon = (steps: readonly ToolPart[]) => iconOf(steps[0]!);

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

const isComputerStep = (part: Message["parts"][number]): part is ToolPart =>
  part.type === "tool" && !folderStep(part) && !isDocumentStep(part) && !isOthersStep(part);

/** Whether the service saves the files after this reply: it had the computer to the end. */
const saves = ({ parts }: AssistantMessage) => {
  const steps = parts.filter(isComputerStep);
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

/** Whether its model used the computer. */
export const hasStep = ({ parts }: AssistantMessage) => parts.some(isComputerStep);

/** What came of the work of a finished reply, in a sentence. Who stopped it hears that of the reply. */
export function outcomeOf(message: AssistantMessage): string | undefined {
  const how = workEnd(message)?.how;
  return how === "stopped" ? undefined : t(`announce.work.${how ?? "done"}`);
}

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
