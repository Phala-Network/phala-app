// The user's computer: what a reply shows of each step there, whether models may use it, and its files.
import { effect, type JSX, signal, Storage, Text, untracked, View } from "nsh";
import { Icon, icons, LIT_QUIET, PressTarget, Unfold, WorkingMark } from "../ui";
import { marked } from "./engine/hidden";
import type { AssistantMessage, GivenFile, Message, ToolPart } from "./engine/types";
import { countText, sentences, t, type TextKey } from "./i18n";
import { savedAs } from "./preview/FileCards";
import { saveItem } from "./preview/save";
import { hasFailed, isDocumentStep, isFolderStep, isOthersStep, isPending, workEnd, type WorkPart } from "./reply-parts";
import { pageLabel } from "./LinkedPage";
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
  ["The user declined", "denied"], ["Denied", "denied"], ["Folder access was removed", "removed"], ["Could not verify", "unverified"], ["Name already in use", "taken"], ["Limit of", "limit"], ["File too large", "tooLarge"],
  ["Cannot create files on a network drive", "network"], ["This name is hidden", "name"], ["Could not open this folder", "folder"], ["Could not create the file", "failed"],
] as const;
const saidOf = ({ error, output }: ToolPart) => error ? SAID.find(([start]) => output?.text?.startsWith(start))?.[1] : undefined;

/** What the model says that a command does, in one line and without marks that turn the direction of the text around it. */
const described = ({ input }: ToolPart) => words(input.description).slice(0, 200).replace(/\s+/g, " ").replace(/[\p{Cc}\p{Cf}]/gu, "").trim();

export type End = NonNullable<ReturnType<typeof workEnd>>["how"];

type Stage = "running" | "done" | "failed" | "unfinished";
const stageOf = (part: WorkPart): Stage => hasFailed(part) ? "failed" : isPending(part) ? "unfinished" : "done";

/** What one step did, with its path and how far it came. `plain`: for somebody who does not read commands. */
function labelOf(part: WorkPart, stage: Stage, plain: boolean): string {
  if (part.type === "page") return part.error ? reasonOf(part) : pageLabel(part, stage === "running");
  if (isDocumentStep(part)) return documentLabel(part, stage === "running");
  const { name, state, error } = part;
  if (folderStep(part)) {
    if (isCreation(part)) {
      if (part.checking) return t("folderStep.create.checking", { path: marked(words(part.input.path)) });
      const said = saidOf(part);
      return t(`folderStep.create.${said === "denied" || said === "taken" || said === "removed" || said === "unverified" ? said : stage === "done" && !isMade(part) ? "failed" : stage}`, { path: marked(words(part.input.path)) });
    }
    const action = known(["list", "search", "read"], name.slice("folder_".length));
    return action ? t(`folderStep.${action}.${stage}`, { path: words(part.input.path) || t("folderStep.root"), query: words(part.input.query) }) : t("folderStep.step");
  }
  if (error && !["invalid", "refused", "tooLarge", "storageFull", "limit"].includes(error)) return t(`computer.${known(ENDS, error) ?? "unavailable"}`);
  if (name === "run_command" && described(part)) return stage === "failed" || stage === "unfinished" ? `${t(`computer.end.${stage}`)} · ${described(part)}` : described(part);
  const [command] = words(part.input.command).trim().split("\n");
  if (name === "run_command" && command) return plain ? t(`computer.work.${stage}`) : t(`computer.run.${stage}`, { command });
  const file = nameOf(part);
  if (name === "write_file" && file) return t(`computer.write.${stage}`, { name: file });
  if (name === "edit_file" && file) return t(`computer.edit.${stage}`, { name: file });
  if (name === "give_file" && file) return t(`computer.give.${stage}`, { name: file });
  if (isOthersStep(part)) return t(state === "input-available" ? "computer.otherToolUnfinished" : "computer.otherTool", { name });
  return t("computer.invalid");
}

/** What was read and searched in a folder. */
function folderSummary(steps: readonly ToolPart[]): string {
  /** Whether a file was made is said of each, and never in a number of steps. */
  const creations = steps.filter(isCreation);
  const say = (those: readonly ToolPart[], several: "folder.created" | "folder.unverified" | "folder.notCreated") => those.length === 1 ? stepLabel(those[0]!) : those.length && countText(several, those.length);
  /** One without a result may have made its file too. */
  const isUnverified = (part: ToolPart) => part.state === "input-available" || saidOf(part) === "unverified";
  const others = steps.filter((part) => !isCreation(part));
  const done = others.filter((part) => stageOf(part) === "done");
  const read = new Set(done.filter(({ name }) => name === "folder_read").map(({ input }) => `${input.folder} ${words(input.path)}`)).size;
  const searched = done.filter(({ name }) => name === "folder_search").length;
  return [
    say(creations.filter(isMade), "folder.created"), say(creations.filter(isUnverified), "folder.unverified"), say(creations.filter((part) => !isMade(part) && !isUnverified(part)), "folder.notCreated"),
    read ? countText("folder.read", read) : !searched && done.length && t("folder.looked"), searched && countText("folder.searched", searched)].filter(Boolean).join(" · ");
}

/**
 * The one line for work of every kind. While it goes on it says what is done now. Then one step says what it did,
 * and several how the work ended and how many they were: what the model got over is told only inside.
 * `thinks`: the last of it is a thought. `end`: the work of the reply ended with these, and not well.
 */
export function workLabel(steps: readonly WorkPart[], { thinks, active, end }: { thinks?: boolean; active?: boolean; end?: End } = {}): string {
  const last = steps.at(-1)!, stage = stageOf(last);
  if (active) return thinks ? t("message.thinking") : labelOf(last, "running", true);
  const stopped = end === "stopped" && t("computer.end.stopped");
  if (steps.length === 1) return stopped && stage !== "failed" ? `${stopped} · ${labelOf(last, stage === "done" ? stage : "running", true)}` : labelOf(last, stage, true);
  const how = stopped || end && t(end === "failed" ? "computer.lastFailed" : "computer.end.unfinished");
  if (last.type === "page" || isDocumentStep(last)) {
    const read = steps.filter((part) => part.type === "page" && part.read).length;
    const summary = last.type === "tool" ? countText("document.steps", steps.length)
      : read ? countText("links.read", read) : countText("links.missed", steps.length);
    return [how, summary].filter(Boolean).join(" · ");
  }
  // Nothing more could be done after it.
  if (end === "failed" && !folderStep(last) && known(ENDS, last.error)) return labelOf(last, stage, true);
  const found = folderStep(last) && folderSummary(steps.filter((part) => part.type === "tool"));
  if (found && end === "failed" && isCreation(last) && known(["denied", "taken"], saidOf(last))) return found;
  return [how || !folderStep(last) && t("computer.work.done"), found || countText("computer.steps", steps.length)].filter(Boolean).join(" · ");
}

/** Why a step of any kind did not end well. */
export function reasonOf(part: WorkPart): string {
  if (part.type === "page") return part.error ? pageLabel(part, false) : part.read ? "" : t("step.unfinished");
  if (isDocumentStep(part) && hasFailed(part)) return t(part.error === "unavailable" ? "document.unavailable" : "document.offered");
  const { error, output, state } = part;
  if (!hasFailed(part)) return state === "input-available" ? t("step.unfinished") : "";
  if (isCreation(part)) {
    const said = saidOf(part);
    return said && said !== "denied" && said !== "removed" ? t(`create.${said}`) : said ? stepLabel(part) : t("create.failed");
  }
  // The words for the model are fixed English.
  if (folderStep(part)) return t(`folderStep.${output?.text?.startsWith("File changed") ? "changed" : known(["invalid", "unavailable"], error) ?? "refused"}`);
  const limit = known(LIMITS, output?.killed);
  if (error === "refused" && output?.text?.trim()) return output.text.trim().split("\n")[0]!;
  return sentences(
    error && t(`computer.${known(["tooLarge", "storageFull", "limit", "invalid", "refused", ...ENDS], error) ?? "unavailable"}`),
    limit && t(`computer.killed.${limit}`),
    Boolean(output?.exit) && t("computer.exit", { code: String(output!.exit) }),
  );
}

/** What else to know of a step. */
const noteOf = (part: ToolPart) => sentences(
  // What the computer said is already there.
  !writtenBy(part).startsWith(reasonOf(part)) && reasonOf(part),
  part.output?.places !== undefined && countText("computer.places", part.output.places),
  (part.shortened || part.output?.length !== undefined) && t("computer.beginning"),
);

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

function documentLabel({ name, state, error }: ToolPart, active: boolean) {
  if (error || state === "output-error") return t("document.writeFailed");
  if (state === "input-available") return t(active ? "document.changing" : "document.interrupted");
  return t(name === "document_create" ? "document.created" : "document.updated");
}

const iconOf = (part: ToolPart) => folderStep(part) ? "folder" as const : "computer" as const;

const inputOf = (part: ToolPart) => folderStep(part) ? "" : (isOthersStep(part) ? Object.keys(part.input).length ? JSON.stringify(part.input, null, 2) : "" : words(part.input.command) || words(part.input.content) || (Object.keys(part.input).length && !nameOf(part) ? JSON.stringify(part.input, null, 2) : "")).trimEnd();
const editOf = ({ name, input }: ToolPart) => name === "edit_file" && words(input.old_string) ? { before: words(input.old_string), after: words(input.new_string) } : undefined;
/** Why a folder step failed is told to the model in fixed words. */
const writtenBy = (part: ToolPart) => folderStep(part) && (part.error || isCreation(part)) ? "" : part.output?.text?.replace(/\n$/, "") ?? "";
/** Where there is nothing else to show of a step. A file that it gave is among those below the reply. */
const pathOf = (part: ToolPart) => inputOf(part) || editOf(part) || writtenBy(part) || part.output?.file ? "" : marked(words(part.input.path)) || (folderStep(part) ? "/" : "");
export const hasDetails = (part: ToolPart) => Boolean(inputOf(part) || editOf(part) || writtenBy(part) || pathOf(part) || noteOf(part));

/** What is in a step. Models and programs wrote it, so it is shown as text and nothing else. */
export function StepDetails(props: { part: ToolPart }) {
  return (
    <Unfold class="gap-3 rounded-(--radius-group) bg-muted px-4 py-3">
      <If when={inputOf(props.part)}>{(input) => <Passage title={t(props.part.name === "run_command" ? "computer.command" : "computer.content")} text={input()} />}</If>
      <If when={editOf(props.part)}>{(edit) => <><Passage title={t("computer.before")} text={edit().before} /><Passage title={t("computer.after")} text={edit().after} /></>}</If>
      <If when={writtenBy(props.part)}>{(written) => <Passage title={t(!folderStep(props.part) ? "computer.output" : props.part.name === "folder_read" ? "computer.content" : "folder.files")} text={written()} />}</If>
      <If when={pathOf(props.part)}>{(path) => <Passage title={t("step.path")} text={path()} />}</If>
      <If when={noteOf(props.part)}>{(note) => <Text class="text-xs leading-4 text-muted-foreground">{note()}</Text>}</If>
    </Unfold>
  );
}

/** The same step among others, or opened, where its command may be read. */
export const stepLabel = (part: WorkPart, active = false) => labelOf(part, active ? "running" : stageOf(part), false);

/** One step among others, or one that an app did in a chat that was taken over. */
export function ComputerStep(props: { part: ToolPart; active: boolean; open: boolean; onToggle: () => void }) {
  const label = () => stepLabel(props.part, props.active);
  /** Opened, it is among the details. */
  const reason = () => !props.open && hasFailed(props.part) && reasonOf(props.part) !== label() ? reasonOf(props.part) : "";
  const opens = () => hasDetails(props.part);
  return (
    <View class="gap-2">
      <View>
        <Line label={label()} icon={iconOf(props.part)} active={props.active} open={props.open} opens={opens()} onToggle={props.onToggle} />
        <If when={reason()}>{(reason) => <Text class="line-clamp-2 pl-5 text-xs leading-4 text-muted-foreground">{reason()}</Text>}</If>
      </View>
      <If when={props.open && opens()}><StepDetails part={props.part} /></If>
    </View>
  );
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
