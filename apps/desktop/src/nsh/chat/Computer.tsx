// The user's computer: what a reply shows of each step there, whether models may use it, and its files.
import { effect, signal, Storage, Text, untracked, View } from "nsh";
import { Button, Icon, icons, PressTarget, Unfold, WorkingMark } from "../ui";
import type { AssistantMessage, GivenFile, Message, ToolPart } from "./engine/types";
import { countText, sentences, t, type TextKey } from "./i18n";
import { savedAs } from "./preview/FileCards";
import { saveItem } from "./preview/save";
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

const documentStep = (part: ToolPart) => part.name.startsWith("document_");
/** Folder steps are display-only on every device, including builds without folder access. */
const folderStep = (part: ToolPart) => part.name.startsWith("folder_");

/** Of a tool of another app, in a chat that was taken over. */
const isOthers = ({ name, error }: ToolPart) => !error && !["run_command", "write_file", "edit_file", "give_file"].includes(name);

/** One line that says what was done, or why not. */
function labelOf(part: ToolPart, active: boolean): string {
  const { name, state, error, output } = part;
  if (documentStep(part)) {
    if (error) return t("document.writeFailed");
    if (state === "input-available") return t(!active ? "document.interrupted" : name === "document_read" ? "document.reading" : "document.changing");
    return t(name === "document_read" ? "document.read" : name === "document_create" ? "document.created" : "document.updated");
  }
  if (folderStep(part)) {
    const action = name === "folder_list" ? "list" : name === "folder_search" ? "search" : name === "folder_read" ? "read" : "step";
    const label = t(`folderStep.${action}`, { path: words(part.input.path) || t("folderStep.root") });
    if (error) return t("folderStep.failed", { label });
    if (state === "input-available" && !active) return t("folderStep.unfinished", { label });
    return label;
  }
  if (error && !["invalid", "refused", "tooLarge", "storageFull", "limit"].includes(error)) return t(`computer.${known(ENDS, error) ?? "unavailable"}`);
  const stage = state !== "input-available" ? error ? "failed" : "done" : active ? "running" : "unfinished";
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
export function ComputerStep(props: { onDocument?: (id: string) => void; part: ToolPart; active: boolean; open: boolean; onToggle: () => void }) {
  const label = () => labelOf(props.part, props.active);
  const input = () => (folderStep(props.part) || isOthers(props.part) ? Object.keys(props.part.input).length ? JSON.stringify(props.part.input, null, 2) : "" : words(props.part.input.command) || words(props.part.input.content) || (Object.keys(props.part.input).length && !nameOf(props.part) ? JSON.stringify(props.part.input, null, 2) : "")).trimEnd();
  const written = () => props.part.output?.text?.replace(/\n$/, "") ?? "";
  const note = () => noteOf(props.part);
  const edit = () => props.part.name === "edit_file" && words(props.part.input.old_string) ? { before: words(props.part.input.old_string), after: words(props.part.input.new_string) } : undefined;
  const document = () => documentStep(props.part) && props.part.state === "output-available" && props.part.name !== "document_read" && props.part.output?.text;
  const opens = () => !documentStep(props.part) && Boolean(input() || edit() || written() || note());
  return (
    // A file that it gave is among those below the reply.
    <If when={!props.part.output?.file}>
      <View class="gap-2">
        <PressTarget disabled={!opens() && !(document() && props.onDocument)} accessibilityLabel={label()} accessibilityState={opens() ? { expanded: props.open } : undefined}
          onPress={() => { const id = document(); if (id) props.onDocument?.(id); else props.onToggle(); }}
          class="min-h-7 pointer-coarse:min-h-(--touch) max-w-full flex-row items-center gap-1.5 self-start rounded-(--radius-control)">
          <If when={props.active && props.part.state === "input-available"} else={<Icon source={documentStep(props.part) ? icons.fileText : icons.monitor} size={14} muted />}><WorkingMark working /></If>
          <Text class="line-clamp-2 min-w-0 shrink text-sm text-muted-foreground">{label()}</Text>
          <If when={document() && props.onDocument}><Icon source={icons.chevronRight} size={14} muted /></If>
          <If when={opens()}><Icon source={props.open ? icons.chevronDown : icons.chevronRight} size={14} muted /></If>
        </PressTarget>
        <If when={props.open && opens()}>
          <Unfold class="gap-3 rounded-(--radius-group) bg-muted px-4 py-3">
            <If when={input()}><Passage title={t(props.part.name === "run_command" ? "computer.command" : "computer.content")} text={input()} /></If>
            <If when={edit()}>{(edit) => <><Passage title={t("computer.before")} text={edit().before} /><Passage title={t("computer.after")} text={edit().after} /></>}</If>
            <If when={written()}><Passage title={t("computer.output")} text={written()} /></If>
            <If when={note()}><Text class="text-xs leading-4 text-muted-foreground">{note()}</Text></If>
          </Unfold>
        </If>
      </View>
    </If>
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
  const steps = parts.filter((part): part is ToolPart => part.type === "tool" && !folderStep(part) && !documentStep(part));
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

const hasStep = ({ parts }: AssistantMessage) => parts.some((part) => part.type === "tool" && !folderStep(part) && !documentStep(part) && !isOthers(part));

/** Under a reply: while a step is under way, that it is, with a way to stop it, and under the first one with a step what it is. */
export function ComputerUse(props: { message: AssistantMessage; working: boolean; onStop?: () => void }) {
  const inUse = () => {
    const last = props.message.parts.at(-1);
    return props.working && last?.type === "tool" && !folderStep(last) && !documentStep(last) && last.state === "input-available";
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
