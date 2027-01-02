// The user's computer: what a reply shows of each step there, whether models may use it, and its files.
import { effect, type JSX, signal, Storage, Text, untracked, View } from "nsh";
import { Button, Icon, icons, LIT_QUIET, PressTarget, Unfold, WorkingMark } from "../ui";
import { marked } from "./engine/hidden";
import type { AssistantMessage, GivenFile, Message, ToolPart } from "./engine/types";
import { type CountKey, countText, sentences, t, type TextKey } from "./i18n";
import { savedAs } from "./preview/FileCards";
import { saveItem } from "./preview/save";
import { MovePairs } from "./MovePairs";
import { isFolderStep, movedIn, movedOf, movesOf } from "./reply-parts";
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

/** What a step writes, in the names of its words. */
const writes = ({ name }: ToolPart) => name === "folder_create" ? "create" : name === "folder_edit" ? "edit" : name === "folder_move" ? "move" : undefined;
const isMade = ({ state, error }: ToolPart) => state === "output-available" && !error;
/** What a step that wrote nothing says of it, by how the words for the model begin: those are fixed English. */
const SAID: Record<"create" | "edit" | "move", readonly (readonly [start: string, note?: TextKey, said?: "denied" | "removed" | "unverified"])[]> = {
  create: [
    ["Denied", , "denied"], ["Folder access was removed", , "removed"], ["Could not verify", "create.unverified", "unverified"], ["Name already in use", "create.taken"], ["Limit of", "create.limit"], ["File too large", "create.tooLarge"],
    ["Cannot create files on a network drive", "create.network"], ["This name is hidden", "create.name"], ["Could not open this folder", "create.folder"], ["Could not create the file", "create.failed"],
  ],
  edit: [
    ["Denied", , "denied"], ["Folder access was removed", , "removed"], ["Could not verify", "edit.unverified", "unverified"], ["File or permission changed", "edit.stale"], ["File changed or has not been read", "edit.stale"],
    ["Read again and quote", "edit.passage"], ["Cannot locate this passage", "edit.passage"], ["Ask for permission", "edit.stale"], ["This file is waiting for recovery", "edit.pending"], ["This chat has reached", "edit.full"], ["Cannot safely change", "edit.locked"], ["Interrupted. Original file intact", "edit.intact"], ["This name is hidden", "create.name"], ["Only .md", "edit.kind"],
    ["Cannot preserve", "edit.encoding"], ["Use UTF-8 text", "edit.encoding"], ["CSV could contain", "edit.formula"], ["Change exceeds", "create.tooLarge"], ["The changed document would", "create.tooLarge"], ["File too large", "create.tooLarge"], ["Folder step limit", "edit.limit"],
  ],
  move: [
    ["Denied", , "denied"], ["Folder access was removed", , "removed"], ["Could not verify", "move.unverified", "unverified"], ["Cannot move pair", "move.pair"], ["Cannot move these files", "move.failed"], ["Chat can only move files on a local", "move.drive"], ["Folder step limit", "move.limit"],
  ],
};
const reasonOf = (part: ToolPart) => { const kind = writes(part); return kind && part.error ? SAID[kind].find(([start]) => part.output?.text?.startsWith(start)) : undefined; };
const saidOf = (part: ToolPart) => reasonOf(part)?.[2];

/** Of a tool of another app, in a chat that was taken over. */
const isOthers = ({ name, error }: ToolPart) => !error && !["run_command", "write_file", "edit_file", "give_file"].includes(name);

/** One line that says what was done, or why not. */
function labelOf(part: ToolPart, active: boolean): string {
  const { name, state, error, output } = part;
  const stage = state !== "input-available" ? error ? "failed" : "done" : active ? "running" : "unfinished";
  if (folderStep(part)) {
    const kind = writes(part);
    if (kind === "move") {
      const count = movesOf(part).length, { length: done } = movedOf(part).moved;
      if (!count) return t("folderStep.step");
      if (part.error && done) return t("folderStep.move.partly", { done, count });
      return countText(`folderStep.move.${part.checking ? "checking" : saidOf(part) ?? (stage === "done" && !isMade(part) ? "failed" : stage)}`, count);
    }
    if (kind) {
      const path = marked(words(part.input.path));
      return t(`folderStep.${kind}.${part.checking ? "checking" : saidOf(part) ?? (stage === "done" && !isMade(part) ? "failed" : stage)}`, { path });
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
  const why = reasonOf(part)?.[1];
  if (writes(part)) return why ? t(why) : "";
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
  const written = () => folderStep(props.part) && (props.part.error || writes(props.part)) ? "" : props.part.output?.text?.replace(/\n$/, "") ?? "";
  const note = () => noteOf(props.part);
  const edit = () => {
    const { name, input } = props.part;
    if (name === "folder_edit" && words(input.before)) return { before: marked(words(input.before)), after: marked(words(input.after)) };
    return name === "edit_file" && words(input.old_string) ? { before: words(input.old_string), after: words(input.new_string) } : undefined;
  };
  /** The files of a plan, and what came of them where that is not the same for all. */
  const moves = () => {
    const { moved, unsure, refused, cause } = movedOf(props.part);
    const groups = cause ? [[t("move.cause"), [cause]], [t("move.others"), refused.filter((one) => one !== cause)]] as const
      : props.part.error && unsure.length ? [[t("move.moved"), moved], [t("move.check"), unsure]] as const : [["", [...moved, ...unsure, ...refused]]] as const;
    return groups.filter(([, files]) => files.length);
  };
  const opens = () => Boolean(input() || edit() || written() || note() || moves().length);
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
            <If when={edit()}>{(edit) => <><Passage title={t("computer.before")} text={edit().before} /><If when={edit().after}><Passage title={t("computer.after")} text={edit().after} /></If></>}</If>
            <If when={written()}><Passage title={t(!folderStep(props.part) ? "computer.output" : props.part.name === "folder_read" ? "computer.content" : "folder.files")} text={written()} /></If>
            <Each of={moves()} key={([title]) => title}>
              {(group) => (
                <View role="group" accessibilityLabel={group()[0]}>
                  <If when={group()[0]}>{(title) => <Text class="text-xs font-medium text-muted-foreground">{title()}</Text>}</If>
                  <MovePairs of={group()[1]} />
                </View>
              )}
            </Each>
            <If when={note()}><Text class="text-xs leading-4 text-muted-foreground">{note()}</Text></If>
          </Unfold>
        </If>
      </View>
    </If>
  );
}

/** What came of the plans of one reply, in files. `missed`: how many were refused, though another one reached all their files. */
function moveWords(plans: readonly ToolPart[]): { said: readonly (string | false)[]; missed: number } {
  if (plans.length < 2) return { said: plans.map((part) => labelOf(part, false)), missed: 0 };
  const { moved, unsure, stays, refused, missed } = movedIn(plans);
  return { missed, said: [
    moved > 0 && countText("folderStep.move.done", moved), unsure > 0 && countText("folderStep.move.unverified", unsure),
    // Why stands there too, where it is one plan and all of it.
    refused.length === 1 && movesOf(refused[0]!).length === stays ? labelOf(refused[0]!, false) : stays > 0 && countText("folder.notMoved", stays),
  ] };
}

/** Steps in a folder that follow one another: what goes on now, then what was done. Opens to the steps. */
export function FolderWork(props: { steps: readonly ToolPart[]; active: boolean; open: boolean; onToggle: () => void; children: JSX.Element }) {
  const running = () => { const last = props.steps.at(-1); return props.active && last?.state === "input-available" ? last : undefined; };
  const label = () => {
    const now = running();
    if (now) return labelOf(now, true);
    /** Whether a file was made or changed is said of each, and never in a number of steps. */
    const say = (kind: "create" | "edit", is: (part: ToolPart) => boolean, several: CountKey) => {
      const those = props.steps.filter((part) => writes(part) === kind && is(part));
      // Several changes may be in one file.
      const files = new Set(those.map(({ input }) => `${input.folder} ${words(input.path)}`)).size;
      return files === 1 ? labelOf(those.at(-1)!, false) : files && countText(several, files);
    };
    /** One without a result may have been done too. */
    const isUnverified = (part: ToolPart) => part.state === "input-available" || saidOf(part) === "unverified";
    const placeOf = ({ input }: ToolPart) => `${input.folder} ${words(input.path)}`;
    const ones = props.steps.filter((part) => writes(part) !== "move");
    const reached = new Set(ones.filter((part) => writes(part) && (isMade(part) || isUnverified(part))).map(placeOf));
    /** One that failed at a file which another step wrote is a step that failed, and no other file. */
    const failed = ones.filter((part) => writes(part) && !isMade(part) && !isUnverified(part));
    const isNot = (part: ToolPart) => failed.includes(part) && !reached.has(placeOf(part));
    const others = props.steps.filter((part) => !writes(part));
    const done = others.filter(({ state }) => state === "output-available");
    const read = new Set(done.filter(({ name }) => name === "folder_read").map(({ input }) => `${input.folder} ${words(input.path)}`)).size;
    const searched = done.filter(({ name }) => name === "folder_search").length;
    const moves = moveWords(props.steps.filter((part) => writes(part) === "move"));
    const missed = others.length - done.length + failed.filter((part) => reached.has(placeOf(part))).length + moves.missed;
    return [
      say("create", isMade, "folder.created"), say("edit", isMade, "folder.changed"), ...moves.said,
      say("create", isUnverified, "folder.unverified"), say("edit", isUnverified, "folder.unsure"),
      say("create", isNot, "folder.notCreated"), say("edit", isNot, "folder.notChanged"),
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
